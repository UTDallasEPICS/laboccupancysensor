#pragma once
// Person tracking on top of motion-based mmWave detections: a line-for-line port of shared/tracker.js.
// Pure logic (no I/O, no clock) so it runs identically on the ESP32 and on a desktop, where
// hub/tools/parity checks it against the JavaScript original on real recordings.
//
// Keep the two in step: a behaviour change made in one must be made in the other, and the parity test
// (`npm test` in hub/) fails until they agree again.

#include <cstdint>
#include <functional>
#include <unordered_map>
#include <vector>

#include "geometry.h"

namespace presence {

// RD-03D speed is cm/s on the wire (mm/s after the firmware's x10); +-248 and +-256 cm/s are "no Doppler"
// sentinels, not real speeds.
bool is_moving(double speed);

struct Detection {
  double x, y, speed;
  bool frozen = false;   // identical to a detection in the previous frame (set by the tracker)
};

struct TrackerOptions {
  double gate_mm = 700;              // a detection this close to where a known person should be is that person
  double reacquire_mm_per_s = 1800;  // ...and the gate widens by this much per second they've been missing
  double max_gate_mm = 3000;
  double max_speed_mm_s = 3000;      // velocity estimates are capped at a fast walk
  double birth_gate_mm = 600;        // a new person's detections must stay this close together while confirmed
  int birth_hits = 4;                // moving detections (~0.4 s) before a new person is reported
  double crowded_mm = 1500;          // a new person this close to someone already walking is often a reflection,
  int crowded_birth_hits = 8;        // ...so needs this many detections instead
  double birth_hit_ratio = 0.6;      // and must show up in this share of frames (reflections flicker)
  double merge_mm = 450;             // closer than this = one person seen twice
  int64_t merge_ms = 1500;
  int64_t duplicate_after_ms = 300;  // a walker unseen this long while another detected walker is within reach
  int64_t lost_walking_ms = 4000;    // lost while walking and never reported stopped: gone after this
  int stopped_hits = 5;              // consecutive still reports (~0.5 s) before someone counts as stopped
  int64_t still_birth_ms = 5000;     // someone already sitting still is counted after this long of live reports
  double clutter_cell_mm = 300;      // static-clutter map resolution
  int64_t clutter_ms = 45000;        // a spot whose reports stay frozen this long is furniture
  int64_t exit_grace_ms = 2500;      // lost at an exit for this long = left
  int64_t max_hold_ms = 1800000;     // forget a still person never seen again (0 = never)
};

struct Track {
  int id;
  double x, y, vx = 0, vy = 0, speed = 0;
  bool confirmed = false;
  bool still = false;       // candidate born from a still report (gets more misses before being dropped)
  int hits = 1, live = 1, moving_hits = 0, frames = 1, need_hits = 4, misses = 0, still_hits = 0;
  int64_t born = 0, last_seen = 0;
  bool last_still = false, detected = true;
  bool has_close_since = false;
  int64_t close_since = 0;
};

enum class Reason { NONE, EXIT, LOST, TIMEOUT, CLUTTER, DUPLICATE, BLIND, RESET };
const char *reason_name(Reason r);

struct TrackEvent {
  enum Type { ENTER, LEAVE } type;
  Track track;   // a copy, as the track was when the event happened
  Reason reason = Reason::NONE;
};

using ExitFn = std::function<bool(double x, double y)>;

class Tracker {
 public:
  explicit Tracker(const TrackerOptions &opts = {}) : o_(opts) {}

  // dets in the room frame (mm, mm/s). Returns the people who appeared and left in this step.
  std::vector<TrackEvent> step(std::vector<Detection> dets, int64_t now, const ExitFn &is_exit);
  // Drop everyone (e.g. the room's sensor went offline long enough that nothing can be inferred).
  std::vector<TrackEvent> clear(Reason reason = Reason::RESET);

  std::vector<const Track *> people() const;
  const std::vector<Track> &tracks() const { return tracks_; }
  TrackerOptions &options() { return o_; }
  size_t clutter_cells() const { return clutter_.size(); }

 protected:
  struct Cell {
    int64_t since, last;
  };

  std::vector<Detection> learn_clutter_(std::vector<Detection> &dets, int64_t now);
  bool is_clutter_(double x, double y, int64_t now) const;
  Point predict_(const Track &t, int64_t now) const;
  void update_(Track &t, const Detection &d, int64_t now, std::vector<TrackEvent> &events);
  void maybe_confirm_(Track &t, int64_t now, std::vector<TrackEvent> &events);
  void merge_duplicates_(int64_t now, std::vector<TrackEvent> &events);
  static uint64_t cell_key_(int64_t cx, int64_t cy);
  int64_t cell_(double v) const;

  TrackerOptions o_;
  std::vector<Track> tracks_;
  int next_id_ = 0;
  std::unordered_map<uint64_t, Cell> clutter_;
  std::vector<std::pair<double, double>> prev_;
};

}  // namespace presence
