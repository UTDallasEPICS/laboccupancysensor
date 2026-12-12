// ESPHome wrapper that makes a board a radar unit: frames -> Room (on-board tracking) -> Batcher -> queue ->
// upload to the central database. See __init__.py for the YAML and hub/src/central.js for the other end.
#pragma once

#include <atomic>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <string>

#include "esphome/core/component.h"
#include "esphome/core/preferences.h"
#include "esphome/components/time/real_time_clock.h"

#include "batcher.h"
#include "flash_ring.h"
#include "room.h"

namespace esphome {
namespace presence_unit {

// Upload batches waiting to be sent, oldest first. RAM (bounded, oldest dropped when full) or an SD card file.
class Queue {
 public:
  virtual ~Queue() = default;
  virtual bool push(const std::string &batch) = 0;
  virtual bool front(std::string &out) = 0;
  virtual void pop() = 0;
  virtual size_t size() const = 0;
  virtual uint32_t dropped() const { return dropped_; }

 protected:
  uint32_t dropped_ = 0;
};

class PresenceUnit : public Component {
 public:
  void set_time(time::RealTimeClock *t) { time_ = t; }
  void set_upload_url(const std::string &u) { upload_url_ = u; }
  void set_config_url(const std::string &u) { config_url_ = u; }
  // Change the hub at runtime (e.g. from a text entity on the unit's web page): "http://10.0.0.5:8765" or a full
  // ".../api/ingest" URL. Empty = USB only. Safe to call from the main loop at any time, also before setup().
  void set_hub_url(const std::string &u, bool persist = false);
  void set_dns_server(const std::string &ip) { dns_server_ = ip; }
  void set_api_key(const std::string &k) { api_key_ = k; }
  void set_upload_interval(uint32_t ms) { upload_interval_ = ms; }
  void set_serial_batches(bool on) { serial_batches_ = on; }
  void set_batch_items(int n) { batch_items_ = n; }
  void set_ram_queue_size(int bytes) { ram_queue_bytes_ = bytes; }
  void set_sd_pins(int clk, int mosi, int miso, int cs) { sd_pins_[0] = clk; sd_pins_[1] = mosi; sd_pins_[2] = miso; sd_pins_[3] = cs; }

  // One radar frame: count targets as (x, y, speed) triples in the sensor's frame (mm, mm/s).
  void add_frame(uint8_t count, const int16_t *xys);

  void setup() override;
  void loop() override;
  void dump_config() override;
  float get_setup_priority() const override { return setup_priority::AFTER_WIFI; }

 protected:
  std::string config_url_for_(const std::string &upload) const;
  void start_upload_task_();
  static int64_t mono_ms();
  bool clock_valid() const;
  static int64_t epoch_ms();
  void apply_config_(const std::string &json, bool save);
  void emit_batches_(int64_t now);
  std::string health_json_(int64_t now);
  static void upload_task_(void *arg);
  void upload_loop_();
  // Live view over Wi-Fi: the newest radar frames, posted a few times a second on a kept-open connection.
  struct LiveFrame { int64_t t; uint8_t n; int16_t xys[9]; };
  std::deque<LiveFrame> live_frames_;   // guarded by mu_
  std::atomic<bool> live_on_{false};
  static void live_task_(void *arg);
  void live_loop_();
  int http_(const char *method, const std::string &url, const std::string &body, std::string *response);

  time::RealTimeClock *time_{nullptr};
  std::string upload_url_, config_url_, api_key_;   // guarded by mu_ once the upload task runs
  bool setup_done_{false}, upload_started_{false};
  int64_t last_net_log_{0};
  std::string dns_server_;
  std::string last_error_;   // why the last request failed to connect (guarded by mu_)
  void prefer_dns_();
  uint32_t upload_interval_{60000};
  bool serial_batches_{true};
  int batch_items_{24};
  int ram_queue_bytes_{49152};
  int sd_pins_[4] = {-1, -1, -1, -1};
  bool sd_ok_{false};
  const char *queue_kind_{"ram"};          // where batches wait: sd, flash or ram

  std::string unit_id_;
  std::string layout_{"default"};
  std::unique_ptr<::presence::Room> room_;
  std::unique_ptr<::presence::Batcher> batcher_;
  int64_t next_tick_{0}, last_emit_{0}, stats_since_{0};
  uint32_t frames_{0}, multi_frames_{0};
  uint8_t max_targets_{0};

  std::mutex mu_;                                  // guards queue_, pending_config_, last_status_
  std::unique_ptr<Queue> queue_;
  std::string pending_config_;
  std::string rx_line_;                            // USB input (loop only)
  int last_status_{0};
  std::atomic<bool> net_ok_{false};
  ESPPreferenceObject pref_;
};

}  // namespace presence_unit
}  // namespace esphome
