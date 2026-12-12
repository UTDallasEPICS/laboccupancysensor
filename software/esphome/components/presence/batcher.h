// Turns a Room's results into upload batches for the central database: finished visits, per-minute room and
// zone time (with the peak headcount), and heatmap time per hour. Everything in a batch is additive (the server
// sums it; peaks take the max), and each batch carries (unit, boot, seq) so a retried upload is applied once.
//
// Times inside the Batcher are the caller's clock (on the ESP32: milliseconds since boot, so tracking works
// before the clock is set). take() shifts them to Unix ms with the offset known at that moment.
#pragma once

#include <cstdint>
#include <map>
#include <string>
#include <tuple>
#include <vector>

#include "room.h"

namespace presence {

class Batcher {
 public:
  Batcher(std::string unit, uint32_t boot) : unit_(std::move(unit)), boot_(boot) {}

  // Call after every Room::tick(now).
  void collect(Room &room, int64_t now);
  // Nothing waiting to be sent.
  bool empty() const { return visits_.empty() && minutes_.empty() && heat_.empty(); }
  // Records waiting (visits + minutes + heat cells).
  size_t pending() const { return visits_.size() + minutes_.size() + heat_.size(); }
  // Drain up to max_items records into one JSON batch. epoch_offset: Unix ms = caller ms + offset.
  // health: a JSON object (or "") describing the unit; layout: the layout version the unit tracked with.
  // uptime_clock: the unit doesn't know the time yet; times stay on its own clock and the receiver, which must
  // get the batch immediately (USB), shifts them by (its time - "sent").
  std::string take(int64_t now, int64_t epoch_offset, const std::string &layout, const std::string &health,
                   size_t max_items = 64, bool uptime_clock = false);
  uint32_t seq() const { return seq_; }
  uint32_t boot() const { return boot_; }

 protected:
  struct Minute {
    int64_t occupied_ms = 0, person_ms = 0;
    int peak = 0;
    std::map<int, Time> zones;
  };
  std::string unit_;
  uint32_t boot_;
  uint32_t seq_ = 0;
  std::vector<Visit> visits_;
  std::map<int64_t, Minute> minutes_;                          // minute start -> totals
  std::map<std::tuple<int64_t, int, int>, int64_t> heat_;      // (hour start, cx, cy) -> person-ms
};

}  // namespace presence
