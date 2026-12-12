#pragma once

#include <esp_partition.h>
#include <vector>

#include "esphome/core/component.h"
#include "esphome/components/web_server_base/web_server_base.h"

namespace esphome::rawlog {

// Format, all little-endian. The partition is a ring of 4 KB sectors; each boot starts a new one.
//   sector header (20 B): u32 magic "RLG1", u32 seq, u32 boot id, u8 mac[6], u8 version, u8 0xFF
//   frame record:   u8 0xA0|n, u32 ms since boot, n x (i16 x mm, i16 y mm, i16 speed mm/s)
//   time record:    u8 0xB0,   u32 ms since boot, i64 unix epoch ms
//   0xFF:           rest of the sector is unwritten
// Empty frames are only written when targets disappear and then every `empty_heartbeat`, so a
// reader fills the time after an empty frame with empty frames until the next record.
static constexpr uint32_t SECTOR = 4096;
static constexpr uint32_t MAGIC = 0x31474C52;  // "RLG1"
static constexpr size_t HEADER = 20;
static constexpr uint8_t VERSION = 1;
static constexpr uint8_t TAG_FRAME = 0xA0;
static constexpr uint8_t TAG_TIME = 0xB0;

class RawLog final : public AsyncWebHandler, public Component {
 public:
  explicit RawLog(web_server_base::WebServerBase *base) : base_(base) {}

  void setup() override;
  void loop() override;
  void dump_config() override;
  float get_setup_priority() const override { return setup_priority::WIFI - 1.0f; }

  void set_min_interval(uint32_t ms) { this->min_interval_ = ms; }
  void set_empty_heartbeat(uint32_t ms) { this->empty_heartbeat_ = ms; }

  // n targets (0-3); xys holds x, y (mm) and speed (mm/s) for each.
  void add_frame(uint8_t n, const int16_t *xys);

  bool canHandle(AsyncWebServerRequest *request) const override;
  void handleRequest(AsyncWebServerRequest *request) override;

 protected:
  void append_(const uint8_t *rec, size_t len);
  void append_time_(uint32_t now);
  void flush_();
  bool open_next_sector_();
  void send_status_(AsyncWebServerRequest *request);
  void send_log_(AsyncWebServerRequest *request);

  web_server_base::WebServerBase *base_;
  const esp_partition_t *part_{nullptr};
  uint32_t sectors_{0};
  uint32_t sector_{0};      // index of the sector being written
  uint32_t seq_{0};         // its sequence number (increases forever, newest wins)
  uint32_t offset_{0};      // bytes already in flash in that sector
  uint32_t used_{0};        // sectors holding data
  uint32_t boot_id_{0};
  uint8_t mac_[6]{};
  std::vector<uint8_t> pending_;
  uint32_t last_flush_{0};

  uint32_t min_interval_{150};
  uint32_t empty_heartbeat_{10000};
  uint32_t last_frame_{0};
  uint8_t last_n_{0};
  bool logged_any_{false};
  bool time_logged_{false};
  uint32_t last_time_rec_{0};
  uint32_t last_time_check_{0};
  uint32_t frames_{0};
};

}  // namespace esphome::rawlog
