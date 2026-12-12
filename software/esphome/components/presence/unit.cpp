#include "unit.h"

#include <algorithm>
#include <cinttypes>
#include <cstring>
#include <sys/time.h>

#if __has_include("esp_crt_bundle.h")
#include "esp_crt_bundle.h"
#define PRESENCE_CRT_BUNDLE 1
#endif
#include "esp_http_client.h"
#include "esp_netif.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_partition.h"
#include "nvs.h"
#include "driver/uart.h"

#include "esphome/core/application.h"
#include "esphome/core/helpers.h"
#include "esphome/core/log.h"
#include "esphome/components/json/json_util.h"
#include "esphome/components/logger/logger.h"
#include "esphome/components/network/util.h"
#ifdef USE_WIFI
#include "esphome/components/wifi/wifi_component.h"
#endif
#ifdef USE_PRESENCE_SD
#include <dirent.h>
#include <sys/stat.h>
#include "driver/sdspi_host.h"
#include "esp_vfs_fat.h"
#include "sdmmc_cmd.h"
#endif

namespace esphome {
namespace presence_unit {

static const char *const TAG = "presence";
static const int64_t TICK_MS = 100;
static const uint32_t CONFIG_EVERY_MS = 5 * 60 * 1000;

// ---- queues ----

class RamQueue : public Queue {
 public:
  explicit RamQueue(size_t max_bytes) : max_(max_bytes) {}
  bool push(const std::string &b) override {
    while (!q_.empty() && bytes_ + b.size() > max_) { bytes_ -= q_.front().size(); q_.pop_front(); dropped_++; }
    q_.push_back(b);
    bytes_ += b.size();
    return true;
  }
  bool front(std::string &out) override { if (q_.empty()) return false; out = q_.front(); return true; }
  void pop() override { if (!q_.empty()) { bytes_ -= q_.front().size(); q_.pop_front(); } }
  size_t size() const override { return q_.size(); }

 protected:
  std::deque<std::string> q_;
  size_t bytes_ = 0, max_;
};

// Queue in the `pqueue` flash partition (see flash_ring.h): survives reboots and power cuts.
class PartitionIO : public ::presence::FlashIO {
 public:
  explicit PartitionIO(const esp_partition_t *p) : p_(p) {}
  uint32_t size() const override { return p_->size / ::presence::FlashRing::SECTOR * ::presence::FlashRing::SECTOR; }
  bool read(uint32_t off, void *dst, size_t n) override { return esp_partition_read(p_, off, dst, n) == ESP_OK; }
  bool write(uint32_t off, const void *src, size_t n) override { return esp_partition_write(p_, off, src, n) == ESP_OK; }
  bool erase_sector(uint32_t off) override {
    return esp_partition_erase_range(p_, off, ::presence::FlashRing::SECTOR) == ESP_OK;
  }

 protected:
  const esp_partition_t *p_;
};
class FlashQueue : public Queue {
 public:
  explicit FlashQueue(const esp_partition_t *p) : io_(p), ring_(io_) {}
  bool init() { return this->ring_.init(); }
  bool push(const std::string &b) override { return this->ring_.push(b); }
  bool front(std::string &out) override { return this->ring_.front(out); }
  void pop() override { this->ring_.pop(); }
  size_t size() const override { return this->ring_.size(); }
  uint32_t dropped() const override { return this->ring_.dropped(); }

 protected:
  PartitionIO io_;
  ::presence::FlashRing ring_;
};

#ifdef USE_PRESENCE_SD
// One file per batch, named by a counter, so a power cut loses at most the batch being written.
class SdQueue : public Queue {
 public:
  static constexpr const char *QDIR = "/sd/pq";
  bool init() {
    mkdir(QDIR, 0775);
    DIR *d = opendir(QDIR);
    if (!d) return false;
    head_ = UINT32_MAX; tail_ = 0;
    while (struct dirent *e = readdir(d)) {
      char *end;
      unsigned long n = strtoul(e->d_name, &end, 10);
      if (end == e->d_name) continue;
      if (n < head_) head_ = n;
      if (n + 1 > tail_) tail_ = n + 1;
    }
    closedir(d);
    if (head_ == UINT32_MAX) head_ = tail_ = 0;
    return true;
  }
  bool push(const std::string &b) override {
    FILE *f = fopen(path_(tail_).c_str(), "w");
    if (!f) { dropped_++; return false; }
    bool ok = fwrite(b.data(), 1, b.size(), f) == b.size();
    ok = fclose(f) == 0 && ok;
    if (!ok) { remove(path_(tail_).c_str()); dropped_++; return false; }
    tail_++;
    return true;
  }
  bool front(std::string &out) override {
    while (head_ < tail_) {
      FILE *f = fopen(path_(head_).c_str(), "r");
      if (f) {
        out.clear();
        char buf[256];
        size_t n;
        while ((n = fread(buf, 1, sizeof(buf), f)) > 0) out.append(buf, n);
        fclose(f);
        if (!out.empty()) return true;
      }
      head_++;   // missing or empty file: skip it
    }
    return false;
  }
  void pop() override { if (head_ < tail_) remove(path_(head_++).c_str()); }
  size_t size() const override { return tail_ - head_; }

 protected:
  std::string path_(uint32_t n) const { char p[32]; snprintf(p, sizeof(p), "%s/%08" PRIu32 ".JSN", QDIR, n); return p; }
  uint32_t head_ = 0, tail_ = 0;
};
#endif

// ---- clocks ----

int64_t PresenceUnit::mono_ms() { return esp_timer_get_time() / 1000; }
int64_t PresenceUnit::epoch_ms() { struct timeval tv; gettimeofday(&tv, nullptr); return (int64_t) tv.tv_sec * 1000 + tv.tv_usec / 1000; }
bool PresenceUnit::clock_valid() const {
  if (this->time_ != nullptr) return this->time_->now().is_valid();
  return epoch_ms() > 1700000000000LL;
}

// ---- NVS (boot counter, cached layout) ----

// (unit, boot, seq) must never repeat, or the server drops new batches as retries of old ones. A counter that
// went missing (NVS erased, e.g. by a partition-table change) restarts at a random value, not at 1.
static uint32_t next_boot() {
  nvs_handle_t h;
  uint32_t boot = 0;
  if (nvs_open("presence", NVS_READWRITE, &h) != ESP_OK) return esp_random() & 0x7FFFFFFF;
  if (nvs_get_u32(h, "boot", &boot) != ESP_OK) boot = esp_random() & 0x3FFFFFFF;
  boot++;
  nvs_set_u32(h, "boot", boot);
  nvs_commit(h);
  nvs_close(h);
  return boot;
}
static std::string load_str(const char *key) {
  nvs_handle_t h;
  std::string s;
  size_t len = 0;
  if (nvs_open("presence", NVS_READONLY, &h) != ESP_OK) return s;
  if (nvs_get_str(h, key, nullptr, &len) == ESP_OK && len > 1) {
    s.resize(len);
    if (nvs_get_str(h, key, &s[0], &len) == ESP_OK) s.resize(len - 1); else s.clear();
  }
  nvs_close(h);
  return s;
}
static void save_str(const char *key, const std::string &s) {
  nvs_handle_t h;
  if (nvs_open("presence", NVS_READWRITE, &h) != ESP_OK) return;
  if (s.empty()) nvs_erase_key(h, key); else nvs_set_str(h, key, s.c_str());
  nvs_commit(h);
  nvs_close(h);
}
static std::string load_config() { return load_str("cfg"); }
static void save_config(const std::string &s) { save_str("cfg", s); }

// ---- setup / loop ----

void PresenceUnit::setup() {
  this->unit_id_ = get_mac_address();
  uint32_t boot = next_boot();
  this->batcher_ = make_unique<::presence::Batcher>(this->unit_id_, boot);
  // Until the central server says otherwise: room frame = sensor frame, no walls (the hub's default for a new sensor).
  ::presence::RoomLayout def;
  def.has_pose = true;
  this->room_ = make_unique<::presence::Room>(def);
  std::string cached = load_config();
  if (!cached.empty()) this->apply_config_(cached, false);

  std::string saved_hub = load_str("hub");
  if (!saved_hub.empty()) {
    ESP_LOGI(TAG, "Hub from the last PHUB: %s", saved_hub.c_str());
    this->upload_url_ = saved_hub;
    this->config_url_.clear();
  }
  if (this->config_url_.empty() && !this->upload_url_.empty()) this->config_url_ = this->config_url_for_(this->upload_url_);

#ifdef USE_PRESENCE_SD
  {
    sdmmc_host_t host = SDSPI_HOST_DEFAULT();
    host.slot = SPI2_HOST;
    spi_bus_config_t bus = {};
    bus.mosi_io_num = this->sd_pins_[1];
    bus.miso_io_num = this->sd_pins_[2];
    bus.sclk_io_num = this->sd_pins_[0];
    bus.quadwp_io_num = -1;
    bus.quadhd_io_num = -1;
    bus.max_transfer_sz = 4000;
    sdmmc_card_t *card = nullptr;
    esp_err_t err = spi_bus_initialize((spi_host_device_t) host.slot, &bus, SDSPI_DEFAULT_DMA);
    if (err == ESP_OK) {
      sdspi_device_config_t dev = SDSPI_DEVICE_CONFIG_DEFAULT();
      dev.gpio_cs = (gpio_num_t) this->sd_pins_[3];
      dev.host_id = (spi_host_device_t) host.slot;
      esp_vfs_fat_sdmmc_mount_config_t mc = {};
      mc.format_if_mount_failed = false;
      mc.max_files = 2;
      mc.allocation_unit_size = 16 * 1024;
      err = esp_vfs_fat_sdspi_mount("/sd", &host, &dev, &mc, &card);
    }
    if (err == ESP_OK) {
      auto q = make_unique<SdQueue>();
      if (q->init()) { this->queue_ = std::move(q); this->sd_ok_ = true; this->queue_kind_ = "sd"; }
    }
    if (!this->sd_ok_) ESP_LOGW(TAG, "SD card not available (%s): queueing in RAM", esp_err_to_name(err));
  }
#endif
  if (!this->queue_) {
    const esp_partition_t *p = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, (esp_partition_subtype_t) 0x41, "pqueue");
    if (p != nullptr) {
      auto q = make_unique<FlashQueue>(p);
      if (q->init()) { this->queue_kind_ = "flash"; this->queue_ = std::move(q); }
    }
  }
  if (!this->queue_) { this->queue_kind_ = "ram"; this->queue_ = make_unique<RamQueue>(this->ram_queue_bytes_); }
  if (this->queue_->size()) ESP_LOGI(TAG, "%u batches waiting in the %s queue from before the reboot", (unsigned) this->queue_->size(), this->queue_kind_);

  this->next_tick_ = this->last_emit_ = this->stats_since_ = mono_ms();
  this->setup_done_ = true;
  if (!this->upload_url_.empty()) this->start_upload_task_();
}

std::string PresenceUnit::config_url_for_(const std::string &upload) const {
  size_t p = upload.rfind("/api/ingest");
  return p == std::string::npos ? std::string() : upload.substr(0, p) + "/api/units/" + this->unit_id_ + "/config";
}

void PresenceUnit::start_upload_task_() {
  if (this->upload_started_) return;
  this->upload_started_ = true;
  xTaskCreate(upload_task_, "presence_up", 8192, this, 1, nullptr);
  this->live_on_ = true;
  xTaskCreate(live_task_, "presence_live", 8192, this, 1, nullptr);
}

void PresenceUnit::set_hub_url(const std::string &in, bool persist) {
  std::string u = in;
  while (!u.empty() && (u.back() == '/' || u.back() == ' ')) u.pop_back();
  while (!u.empty() && u.front() == ' ') u.erase(0, 1);
  if (!u.empty() && u.find("://") == std::string::npos) u = "http://" + u;
  if (!u.empty() && u.rfind("/api/ingest") == std::string::npos) u += "/api/ingest";
  {
    std::lock_guard<std::mutex> l(this->mu_);
    if (u == this->upload_url_) return;
    this->upload_url_ = u;
    this->config_url_ = this->unit_id_.empty() || u.empty() ? std::string() : this->config_url_for_(u);
  }
  if (persist) save_str("hub", u);
  ESP_LOGI(TAG, "Hub set to %s", u.empty() ? "USB only" : u.c_str());
  if (this->setup_done_ && !u.empty()) this->start_upload_task_();
}

void PresenceUnit::add_frame(uint8_t count, const int16_t *xys) {
  std::vector<::presence::Detection> dets;
  dets.reserve(count);
  for (uint8_t i = 0; i < count; i++) dets.push_back({(double) xys[i * 3], (double) xys[i * 3 + 1], (double) xys[i * 3 + 2]});
  int64_t now = mono_ms();
  this->room_->ingest(dets, now);
  if (this->live_on_) {
    LiveFrame f{now, (uint8_t) std::min<int>(count, 3), {}};
    memcpy(f.xys, xys, f.n * 3 * sizeof(int16_t));
    std::lock_guard<std::mutex> l(this->mu_);
    this->live_frames_.push_back(f);
    while (this->live_frames_.size() > 20) this->live_frames_.pop_front();   // hub unreachable: keep only the newest
  }
  this->frames_++;
  if (count > 1) this->multi_frames_++;
  if (count > this->max_targets_) this->max_targets_ = count;
}

void PresenceUnit::loop() {
  int64_t now = mono_ms();
  if (now - this->next_tick_ > ::presence::Room::MAX_TICK_MS) this->next_tick_ = now;   // stalled: don't replay the gap
  while (this->next_tick_ <= now) {
    this->room_->tick(this->next_tick_);
    this->batcher_->collect(*this->room_, this->next_tick_);
    this->next_tick_ += TICK_MS;
  }

  // A layout pushed by the hub over USB: "PCONFIG {json}" on the logger's UART.
  if (logger::global_logger != nullptr) {
    uint8_t buf[128];
    int n;
    while ((n = uart_read_bytes(logger::global_logger->get_uart_num(), buf, sizeof(buf), 0)) > 0) {
      for (int i = 0; i < n; i++) {
        char c = (char) buf[i];
        if (c == '\n' || c == '\r') {
          if (this->rx_line_.rfind("PCONFIG ", 0) == 0) this->apply_config_(this->rx_line_.substr(8), true);
          // The hub over USB telling the unit where to upload over Wi-Fi (e.g. a tunnel URL): kept across reboots.
          else if (this->rx_line_.rfind("PHUB ", 0) == 0) this->set_hub_url(this->rx_line_.substr(5), true);
          this->rx_line_.clear();
        } else if (this->rx_line_.size() < 8192) {
          this->rx_line_ += c;
        }
      }
    }
  }

  std::string cfg;
  {
    std::lock_guard<std::mutex> l(this->mu_);
    cfg.swap(this->pending_config_);
  }
  if (!cfg.empty()) this->apply_config_(cfg, true);

  if (now - this->last_emit_ >= (int64_t) this->upload_interval_) {
    this->last_emit_ = now;
    this->emit_batches_(now);
  }

#ifdef USE_WIFI
  // Network status for bring-up on a new network: address, whether the clock is set, last upload result.
  if (now - this->last_net_log_ >= 30000) {
    this->last_net_log_ = now;
    if (network::is_connected()) {
      char ip[40] = "?";
      for (auto &a : network::get_ip_addresses())
        if (a.is_set() && a.is_ip4()) { a.str_to(ip); break; }
      int st;
      {
        std::lock_guard<std::mutex> l(this->mu_);
        st = this->last_status_;
      }
      std::string hub, err;
      {
        std::lock_guard<std::mutex> l(this->mu_);
        hub = this->upload_url_;
        err = this->last_error_;
      }
      ESP_LOGI(TAG, "PNET ip=%s rssi=%d clock=%s upload=%d%s%s hub=%s", ip, wifi::global_wifi_component->wifi_rssi(),
               this->time_ != nullptr && this->time_->now().is_valid() ? "set" : "NOT SET", st,
               st == 200 || err.empty() ? "" : " err=", st == 200 ? "" : err.c_str(), hub.c_str());
    } else {
      ESP_LOGI(TAG, "PNET not connected");
    }
  }
#endif
}

// Package everything collected since the last batch. With the time known, batches carry Unix ms and go to the
// upload queue (and to USB). Without it they wait in the Batcher (which keeps its own clock) until SNTP sets the
// time; with no upload URL configured, they go to USB on the uptime clock for the hub to place.
void PresenceUnit::emit_batches_(int64_t now) {
  bool valid = this->clock_valid();
  bool uptime = !valid && this->upload_url_.empty() && this->serial_batches_;
  if (!valid && !uptime) {
    ESP_LOGW(TAG, "clock not set yet: holding %u records", (unsigned) this->batcher_->pending());
    return;
  }
  int64_t offset = valid ? epoch_ms() - now : 0;
  std::string health = this->health_json_(now);
  while (!this->batcher_->empty()) {
    std::string b = this->batcher_->take(now, offset, this->layout_, health, (size_t) this->batch_items_, uptime);
    health.clear();   // once per round is enough
    if (this->serial_batches_) ESP_LOGI(TAG, "PBATCH %s", b.c_str());
    if (!this->upload_url_.empty()) {
      std::lock_guard<std::mutex> l(this->mu_);
      this->queue_->push(b);
    }
  }
  this->frames_ = this->multi_frames_ = 0;
  this->max_targets_ = 0;
  this->stats_since_ = now;
}

std::string PresenceUnit::health_json_(int64_t now) {
  double secs = (now - this->stats_since_) / 1000.0;
  size_t queued;
  uint32_t dropped;
  int status;
  {
    std::lock_guard<std::mutex> l(this->mu_);
    queued = this->queue_->size();
    dropped = this->queue_->dropped();
    status = this->last_status_;
  }
  int rssi = 0;
#ifdef USE_WIFI
  if (wifi::global_wifi_component != nullptr) rssi = wifi::global_wifi_component->wifi_rssi();
#endif
  char s[320];
  snprintf(s, sizeof(s),
           "{\"fps\":%.1f,\"maxTargets\":%u,\"multiFrames\":%" PRIu32 ",\"live\":%s,\"queued\":%u,\"dropped\":%" PRIu32
           ",\"sd\":%s,\"queue\":\"%s\",\"rssi\":%d,\"lastStatus\":%d,\"uptimeS\":%" PRId64 ",\"freeHeap\":%" PRIu32 "}",
           secs > 0 ? this->frames_ / secs : 0.0, this->max_targets_, this->multi_frames_,
           this->room_->live(now) ? "true" : "false", (unsigned) queued, dropped, this->sd_ok_ ? "true" : "false", this->queue_kind_, rssi,
           status, now / 1000, (uint32_t) esp_get_free_heap_size());
  return s;
}

// The unit's layout from the central server (GET /api/units/<unit>/config), in the room frame.
void PresenceUnit::apply_config_(const std::string &text, bool save) {
  ::presence::RoomLayout lay;
  std::string version;
  bool ok = json::parse_json(text, [&](JsonObject root) -> bool {
    version = root["layout"] | "";
    if (version.empty()) return false;
    JsonVariant pose = root["pose"];
    lay.has_pose = !pose.isNull();
    if (lay.has_pose) lay.pose = {pose["x"] | 0.0, pose["y"] | 0.0, pose["phi"] | 1.5707963267948966};
    lay.mirror = root["mirror"] | false;
    for (JsonVariant p : root["walls"].as<JsonArray>()) lay.walls.push_back({p["x"] | 0.0, p["y"] | 0.0});
    for (JsonVariant z : root["zones"].as<JsonArray>()) {
      ::presence::Zone zone;
      zone.id = z["id"] | 0;
      std::string kind = z["kind"] | "area";
      zone.exit = kind == "exit";
      zone.ignore = kind == "ignore";
      for (JsonVariant p : z["polygon"].as<JsonArray>()) zone.polygon.push_back({p["x"] | 0.0, p["y"] | 0.0});
      lay.zones.push_back(std::move(zone));
    }
    if (root["maxHoldMs"].is<int64_t>()) lay.tracker.max_hold_ms = root["maxHoldMs"].as<int64_t>();
    return true;
  });
  if (!ok) { ESP_LOGW(TAG, "ignoring an unreadable layout"); return; }
  if (version == this->layout_) return;
  // Close what the old layout saw (visits end now), then track with the new one.
  int64_t now = mono_ms();
  this->room_->shutdown(now);
  this->batcher_->collect(*this->room_, now);
  this->room_ = make_unique<::presence::Room>(lay);
  ESP_LOGI(TAG, "layout %s -> %s (%u walls, %u zones)", this->layout_.c_str(), version.c_str(), (unsigned) lay.walls.size(),
           (unsigned) lay.zones.size());
  this->layout_ = version;
  if (save) save_config(text);
}

// ---- upload (own task: TLS handshakes take seconds) ----

void PresenceUnit::upload_task_(void *arg) { static_cast<PresenceUnit *>(arg)->upload_loop_(); }
void PresenceUnit::live_task_(void *arg) { static_cast<PresenceUnit *>(arg)->live_loop_(); }

// Every ~250 ms: POST {"frames":[[ageMs,x,y,speed,...],...]} to <hub>/api/units/<id>/live, reusing one
// keep-alive connection (a TLS handshake per post would be far too slow). The hub replays the frames into its
// live view; nothing here is stored, so frames that can't be sent are simply dropped.
void PresenceUnit::live_loop_() {
  esp_http_client_handle_t h = nullptr;
  std::string url, body;
  std::vector<LiveFrame> frames;
  for (;;) {
    vTaskDelay(pdMS_TO_TICKS(250));
    std::string base;
    {
      std::lock_guard<std::mutex> l(this->mu_);
      base = this->upload_url_;
      frames.assign(this->live_frames_.begin(), this->live_frames_.end());
      this->live_frames_.clear();
    }
    if (frames.empty() || base.empty() || !network::is_connected()) continue;
    size_t p = base.rfind("/api/ingest");
    if (p == std::string::npos) continue;
    std::string want = base.substr(0, p) + "/api/units/" + this->unit_id_ + "/live";
    if (h != nullptr && want != url) { esp_http_client_cleanup(h); h = nullptr; }
    if (h == nullptr) {
      url = want;
      esp_http_client_config_t c = {};
      c.url = url.c_str();
      c.timeout_ms = 5000;
      c.method = HTTP_METHOD_POST;
      c.keep_alive_enable = true;
#ifdef PRESENCE_CRT_BUNDLE
      if (url.rfind("https://", 0) == 0) c.crt_bundle_attach = esp_crt_bundle_attach;
#endif
      h = esp_http_client_init(&c);
      if (h == nullptr) { vTaskDelay(pdMS_TO_TICKS(5000)); continue; }
      if (!this->api_key_.empty()) esp_http_client_set_header(h, "Authorization", ("Bearer " + this->api_key_).c_str());
      esp_http_client_set_header(h, "Content-Type", "application/json");
    }
    int64_t now = mono_ms();
    body = "{\"frames\":[";
    char num[16];
    for (size_t i = 0; i < frames.size(); i++) {
      if (i) body += ',';
      snprintf(num, sizeof(num), "[%d", (int) (now - frames[i].t));
      body += num;
      for (int k = 0; k < frames[i].n * 3; k++) { snprintf(num, sizeof(num), ",%d", frames[i].xys[k]); body += num; }
      body += ']';
    }
    body += "]}";
    esp_http_client_set_post_field(h, body.data(), body.size());
    esp_err_t err = esp_http_client_perform(h);
    int st = err == ESP_OK ? esp_http_client_get_status_code(h) : -1;
    if (st != 200) {
      // Start over with a fresh connection, and wait longer if the hub doesn't know this route (an older hub).
      esp_http_client_cleanup(h);
      h = nullptr;
      vTaskDelay(pdMS_TO_TICKS(st == 404 || st == 401 ? 30000 : 2000));
    }
  }
}

// Put dns_server_ first and the network's own DNS second. Re-checked every pass: a DHCP renewal resets it.
void PresenceUnit::prefer_dns_() {
  if (this->dns_server_.empty()) return;
  esp_netif_t *n = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
  if (n == nullptr) return;
  esp_ip4_addr_t want;
  if (esp_netif_str_to_ip4(this->dns_server_.c_str(), &want) != ESP_OK) return;
  esp_netif_dns_info_t main{}, backup{};
  esp_netif_get_dns_info(n, ESP_NETIF_DNS_MAIN, &main);
  if (main.ip.type == ESP_IPADDR_TYPE_V4 && main.ip.u_addr.ip4.addr == want.addr) return;
  if (main.ip.type == ESP_IPADDR_TYPE_V4 && main.ip.u_addr.ip4.addr != 0) esp_netif_set_dns_info(n, ESP_NETIF_DNS_BACKUP, &main);
  backup.ip.type = ESP_IPADDR_TYPE_V4;
  backup.ip.u_addr.ip4 = want;
  esp_netif_set_dns_info(n, ESP_NETIF_DNS_MAIN, &backup);
  ESP_LOGI(TAG, "DNS: %s first, " IPSTR " as backup", this->dns_server_.c_str(), IP2STR(&main.ip.u_addr.ip4));
}

void PresenceUnit::upload_loop_() {
  uint32_t backoff = 2000, last_config = 0;
  bool have_config = false;
  std::string batch, resp;
  std::string upload_url, config_url;
  for (;;) {
    if (!network::is_connected()) { vTaskDelay(pdMS_TO_TICKS(2000)); continue; }
    this->prefer_dns_();
    {
      std::lock_guard<std::mutex> l(this->mu_);
      if (upload_url != this->upload_url_) have_config = false;   // a new hub: fetch its layout
      upload_url = this->upload_url_;
      config_url = this->config_url_;
    }
    if (upload_url.empty()) { vTaskDelay(pdMS_TO_TICKS(2000)); continue; }
    uint32_t t = (uint32_t) mono_ms();
    if (!config_url.empty() && (!have_config || t - last_config > CONFIG_EVERY_MS)) {
      last_config = t;
      int st = this->http_("GET", config_url, "", &resp);
      if (st == 200) {
        have_config = true;
        std::lock_guard<std::mutex> l(this->mu_);
        this->pending_config_ = resp;
      }
    }
    bool any;
    {
      std::lock_guard<std::mutex> l(this->mu_);
      any = this->queue_->front(batch);
    }
    if (!any) { vTaskDelay(pdMS_TO_TICKS(1000)); continue; }
    int st = this->http_("POST", upload_url, batch, &resp);
    {
      std::lock_guard<std::mutex> l(this->mu_);
      this->last_status_ = st;
      // Applied (or already applied), or a batch the server can never accept: done with it.
      if (st == 200 || st == 400 || st == 413) this->queue_->pop();
    }
    if (st == 200) { backoff = 2000; if (!have_config) last_config = 0; continue; }
    // 409: the unit isn't in a room yet; 401: wrong key; 5xx / no connection: server trouble. Keep it, retry.
    if (st == 409) have_config = false;
    vTaskDelay(pdMS_TO_TICKS(backoff));
    backoff = std::min<uint32_t>(backoff * 2, 30000);
  }
}

int PresenceUnit::http_(const char *method, const std::string &url, const std::string &body, std::string *response) {
  esp_http_client_config_t c = {};
  c.url = url.c_str();
  c.timeout_ms = 15000;
  c.method = strcmp(method, "POST") == 0 ? HTTP_METHOD_POST : HTTP_METHOD_GET;
#ifdef PRESENCE_CRT_BUNDLE
  if (url.rfind("https://", 0) == 0) c.crt_bundle_attach = esp_crt_bundle_attach;
#endif
  esp_http_client_handle_t h = esp_http_client_init(&c);
  if (h == nullptr) return -1;
  if (!this->api_key_.empty()) esp_http_client_set_header(h, "Authorization", ("Bearer " + this->api_key_).c_str());
  if (!body.empty()) esp_http_client_set_header(h, "Content-Type", "application/json");
  int status = -1;
  esp_err_t err = esp_http_client_open(h, body.size());
  if (err != ESP_OK) {
    std::lock_guard<std::mutex> l(this->mu_);
    this->last_error_ = esp_err_to_name(err);
  }
  if (err == ESP_OK) {
    // TLS writes are capped (~4 KB a record): keep writing until the whole batch is out.
    size_t sent = 0;
    while (sent < body.size()) {
      int w = esp_http_client_write(h, body.data() + sent, body.size() - sent);
      if (w <= 0) break;
      sent += w;
    }
    if (sent < body.size()) {
      std::lock_guard<std::mutex> l(this->mu_);
      this->last_error_ = "write failed after " + std::to_string(sent) + " of " + std::to_string(body.size()) + " bytes";
    } else {
      esp_http_client_fetch_headers(h);
      status = esp_http_client_get_status_code(h);
      response->clear();
      char buf[256];
      int n;
      while ((n = esp_http_client_read(h, buf, sizeof(buf))) > 0 && response->size() < 16384) response->append(buf, n);
    }
  }
  esp_http_client_close(h);
  esp_http_client_cleanup(h);
  return status;
}

void PresenceUnit::dump_config() {
  ESP_LOGCONFIG(TAG, "Presence unit %s (boot %" PRIu32 ")", this->unit_id_.c_str(), this->batcher_->boot());
  ESP_LOGCONFIG(TAG, "  Upload: %s", this->upload_url_.empty() ? "USB only" : this->upload_url_.c_str());
  if (!this->config_url_.empty()) ESP_LOGCONFIG(TAG, "  Layout from: %s", this->config_url_.c_str());
  ESP_LOGCONFIG(TAG, "  Layout: %s, every %" PRIu32 " ms, queue: %s (%u waiting)", this->layout_.c_str(),
                this->upload_interval_, this->queue_kind_, (unsigned) this->queue_->size());
}

}  // namespace presence_unit
}  // namespace esphome
