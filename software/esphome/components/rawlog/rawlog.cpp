#include "rawlog.h"

#include <cstring>
#include <sys/time.h>
#include <esp_mac.h>
#include <esp_random.h>

#include "esphome/core/hal.h"
#include "esphome/core/log.h"

namespace esphome::rawlog {

static const char *const TAG = "rawlog";
static constexpr uint32_t FLUSH_MS = 2000;
static constexpr uint32_t TIME_EVERY_MS = 10 * 60 * 1000;  // re-anchor so clock corrections reach the log

static void put_u32(uint8_t *p, uint32_t v) { memcpy(p, &v, 4); }

static bool clock_valid(int64_t *epoch_ms) {
  struct timeval tv;
  gettimeofday(&tv, nullptr);
  if (tv.tv_sec < 1700000000)  // before Nov 2023: SNTP hasn't set it yet
    return false;
  *epoch_ms = int64_t(tv.tv_sec) * 1000 + tv.tv_usec / 1000;
  return true;
}

void RawLog::setup() {
  this->part_ = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, (esp_partition_subtype_t) 0x40, "rawlog");
  if (this->part_ == nullptr) {
    ESP_LOGE(TAG, "No 'rawlog' partition; flash with partitions_rawlog.csv over USB");
    this->mark_failed();
    return;
  }
  this->sectors_ = this->part_->size / SECTOR;
  this->boot_id_ = esp_random();
  esp_read_mac(this->mac_, ESP_MAC_WIFI_STA);

  // Resume after the newest sector so older data is overwritten oldest-first.
  uint8_t hdr[HEADER];
  bool found = false;
  for (uint32_t i = 0; i < this->sectors_; i++) {
    if (esp_partition_read(this->part_, i * SECTOR, hdr, HEADER) != ESP_OK)
      continue;
    uint32_t magic, seq;
    memcpy(&magic, hdr, 4);
    memcpy(&seq, hdr + 4, 4);
    if (magic != MAGIC)
      continue;
    this->used_++;
    if (!found || seq > this->seq_) {
      this->seq_ = seq;
      this->sector_ = i;
      found = true;
    }
  }
  if (!found)
    this->sector_ = this->sectors_ - 1;  // so the first sector opened is 0
  this->pending_.reserve(SECTOR);
  if (!this->open_next_sector_()) {
    this->mark_failed();
    return;
  }
  this->base_->init();
  this->base_->add_handler(this);
}

bool RawLog::open_next_sector_() {
  uint32_t next = (this->sector_ + 1) % this->sectors_;
  uint8_t old[4];
  bool reused = esp_partition_read(this->part_, next * SECTOR, old, 4) == ESP_OK && old[0] == (MAGIC & 0xFF) &&
                old[1] == ((MAGIC >> 8) & 0xFF) && old[2] == ((MAGIC >> 16) & 0xFF) && old[3] == (MAGIC >> 24);
  if (esp_partition_erase_range(this->part_, next * SECTOR, SECTOR) != ESP_OK) {
    ESP_LOGE(TAG, "Erasing sector %u failed", (unsigned) next);
    return false;
  }
  uint8_t hdr[HEADER];
  put_u32(hdr, MAGIC);
  put_u32(hdr + 4, this->seq_ + 1);
  put_u32(hdr + 8, this->boot_id_);
  memcpy(hdr + 12, this->mac_, 6);
  hdr[18] = VERSION;
  hdr[19] = 0xFF;
  if (esp_partition_write(this->part_, next * SECTOR, hdr, HEADER) != ESP_OK) {
    ESP_LOGE(TAG, "Writing sector %u header failed", (unsigned) next);
    return false;
  }
  this->sector_ = next;
  this->seq_++;
  this->offset_ = HEADER;
  if (!reused && this->used_ < this->sectors_)
    this->used_++;
  // Every sector carries its own time anchor, so it still decodes once older ones are overwritten.
  this->time_logged_ = false;
  return true;
}

void RawLog::append_(const uint8_t *rec, size_t len) {
  if (this->offset_ + this->pending_.size() + len > SECTOR) {
    this->flush_();
    if (!this->open_next_sector_())
      return;
    this->append_time_(millis());
  }
  this->pending_.insert(this->pending_.end(), rec, rec + len);
}

void RawLog::append_time_(uint32_t now) {
  int64_t epoch;
  if (!clock_valid(&epoch))
    return;
  uint8_t rec[13];
  rec[0] = TAG_TIME;
  put_u32(rec + 1, now);
  memcpy(rec + 5, &epoch, 8);
  this->time_logged_ = true;
  this->last_time_rec_ = now;
  this->append_(rec, sizeof(rec));
}

void RawLog::flush_() {
  if (this->pending_.empty())
    return;
  if (esp_partition_write(this->part_, this->sector_ * SECTOR + this->offset_, this->pending_.data(),
                          this->pending_.size()) != ESP_OK)
    ESP_LOGW(TAG, "Write failed; %u bytes lost", (unsigned) this->pending_.size());
  this->offset_ += this->pending_.size();
  this->pending_.clear();
}

void RawLog::add_frame(uint8_t n, const int16_t *xys) {
  if (this->part_ == nullptr || this->is_failed())
    return;
  uint32_t now = millis();
  uint32_t since = now - this->last_frame_;
  if (n > 0) {
    if (this->logged_any_ && this->last_n_ > 0 && since < this->min_interval_)
      return;
  } else if (this->logged_any_ && this->last_n_ == 0 && since < this->empty_heartbeat_) {
    return;
  }
  uint8_t rec[5 + 3 * 6];
  rec[0] = TAG_FRAME | n;
  put_u32(rec + 1, now);
  memcpy(rec + 5, xys, n * 6);
  this->append_(rec, 5 + n * 6);
  this->last_frame_ = now;
  this->last_n_ = n;
  this->logged_any_ = true;
  this->frames_++;
}

void RawLog::loop() {
  if (this->is_failed())
    return;
  uint32_t now = millis();
  if (now - this->last_time_check_ >= 1000) {
    this->last_time_check_ = now;
    if (!this->time_logged_ || now - this->last_time_rec_ >= TIME_EVERY_MS)
      this->append_time_(now);
  }
  if (now - this->last_flush_ >= FLUSH_MS) {
    this->last_flush_ = now;
    this->flush_();
  }
}

void RawLog::dump_config() {
  ESP_LOGCONFIG(TAG, "Raw frame log:\n  Sectors: %u used of %u (4 KB each)\n  Writing seq %u in sector %u",
                (unsigned) this->used_, (unsigned) this->sectors_, (unsigned) this->seq_, (unsigned) this->sector_);
}

bool RawLog::canHandle(AsyncWebServerRequest *request) const {
  if (request->method() != HTTP_GET)
    return false;
  char buf[AsyncWebServerRequest::URL_BUF_SIZE];
  StringRef url = request->url_to(buf);
  return url == "/rawlog" || url == "/rawlog.bin";
}

void RawLog::handleRequest(AsyncWebServerRequest *request) {
  char buf[AsyncWebServerRequest::URL_BUF_SIZE];
  if (request->url_to(buf) == "/rawlog.bin") {
    this->send_log_(request);
  } else {
    this->send_status_(request);
  }
}

void RawLog::send_status_(AsyncWebServerRequest *request) {
  int64_t epoch;
  bool valid = clock_valid(&epoch);
  char out[256];
  snprintf(out, sizeof(out),
           "{\"mac\":\"%02x%02x%02x%02x%02x%02x\",\"sectors\":%u,\"used\":%u,\"seq\":%u,\"frames_this_boot\":%u,"
           "\"uptime_s\":%u,\"clock\":%s,\"epoch_ms\":%lld}",
           this->mac_[0], this->mac_[1], this->mac_[2], this->mac_[3], this->mac_[4], this->mac_[5],
           (unsigned) this->sectors_, (unsigned) this->used_, (unsigned) this->seq_, (unsigned) this->frames_,
           (unsigned) (millis() / 1000), valid ? "true" : "false", valid ? (long long) epoch : 0LL);
  request->send(200, "application/json", out);
}

// Streams every sector that holds data, in partition order; the reader sorts them by seq.
// Up to FLUSH_MS of the newest frames are still in RAM and not included.
void RawLog::send_log_(AsyncWebServerRequest *request) {
  httpd_req_t *req = *request;
  httpd_resp_set_type(req, "application/octet-stream");
  httpd_resp_set_hdr(req, "Content-Disposition", "attachment; filename=\"rawlog.bin\"");
  auto *sector = new uint8_t[SECTOR];
  for (uint32_t i = 0; i < this->sectors_; i++) {
    if (esp_partition_read(this->part_, i * SECTOR, sector, SECTOR) != ESP_OK)
      continue;
    uint32_t magic;
    memcpy(&magic, sector, 4);
    if (magic != MAGIC)
      continue;
    if (httpd_resp_send_chunk(req, reinterpret_cast<const char *>(sector), SECTOR) != ESP_OK)
      break;  // client went away
  }
  delete[] sector;
  httpd_resp_send_chunk(req, nullptr, 0);
}

}  // namespace esphome::rawlog
