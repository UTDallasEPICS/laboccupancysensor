// A queue of upload batches in raw NOR flash that survives reboots and power cuts. Plain C++ over FlashIO, so
// the same code runs on the ESP32 (esp_partition) and in the host test (hub/tools/parity/flashring_test.cpp).
//
// Layout: sectors of SECTOR bytes, each filled from its start with records that never cross a sector:
//   u16 magic | u16 len | u32 seq | u32 crc (of seq, len, payload) | u32 state | payload, padded to 4 bytes
// state is 0xFFFFFFFF while pending and is overwritten with 0 once sent: NOR flash can clear bits without an
// erase, so acknowledging a batch never rewrites anything else. Records are appended in a ring; entering a
// sector erases it, dropping whatever pending batches it still held (the oldest). At boot the ring is rebuilt
// by scanning: the record with the highest seq marks the write position, and pending records are re-queued in
// seq order. A record torn by a power cut fails its CRC; that sector takes no more writes.
//
// Delivery is at least once: a batch whose acknowledgement was cut short is sent again (the server dedupes).
#pragma once

#include <cstddef>
#include <cstdint>
#include <deque>
#include <string>

namespace presence {

class FlashIO {
 public:
  virtual ~FlashIO() = default;
  virtual uint32_t size() const = 0;   // bytes, a multiple of FlashRing::SECTOR
  virtual bool read(uint32_t off, void *dst, size_t n) = 0;
  virtual bool write(uint32_t off, const void *src, size_t n) = 0;   // can only clear bits
  virtual bool erase_sector(uint32_t off) = 0;                          // sets SECTOR bytes to 0xFF
};

class FlashRing {
 public:
  static constexpr uint32_t SECTOR = 4096;
  static constexpr uint32_t HEADER = 16;
  static constexpr uint32_t MAX_PAYLOAD = SECTOR - HEADER;

  explicit FlashRing(FlashIO &io) : io_(io) {}
  // Rebuild the queue from what is in flash. Returns false if the flash can't be read.
  bool init();
  // Append a batch. False if it is too big or the flash failed (then counted as dropped).
  bool push(const std::string &payload);
  // The oldest pending batch, without removing it.
  bool front(std::string &out);
  // Mark the oldest pending batch sent.
  void pop();
  size_t size() const { return pending_.size(); }
  uint32_t dropped() const { return dropped_; }

 protected:
  struct Entry {
    uint32_t off;
    uint16_t len;
    uint32_t seq;
  };
  static uint32_t crc32(uint32_t crc, const uint8_t *p, size_t n);
  static uint32_t record_crc(uint32_t seq, uint16_t len, const uint8_t *payload);
  static uint32_t padded(uint32_t len) { return (len + 3) & ~3u; }
  bool start_sector_(uint32_t sector);

  FlashIO &io_;
  std::deque<Entry> pending_;
  uint32_t write_off_ = 0;      // next record goes here
  bool sector_open_ = false;    // write_off_ is inside an erased (or partly written) sector we may append to
  uint32_t next_seq_ = 1;
  uint32_t dropped_ = 0;
};

}  // namespace presence
