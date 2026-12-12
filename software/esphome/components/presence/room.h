#pragma once
// One room watched by one sensor: turns radar frames into tracked people, visits and occupied time.
// A port of the single-sensor path through hub/src/building.js (heatmap left out). Pure with respect to
// time: every entry point takes `now` (epoch ms), so recordings replay deterministically.

#include <cstdint>
#include <map>
#include <vector>

#include "geometry.h"
#include "tracker.h"

namespace presence {

struct Zone {
  int id;
  bool exit;                     // a way out (door) rather than an area to time
  bool ignore = false;           // nothing detected here is tracked (a fan, a curtain, a fixed reflection)
  std::vector<Point> polygon;    // room frame, mm
};

struct RoomLayout {
  bool has_pose = false;         // false: the sensor hasn't been placed; nothing is tracked
  Pose pose{0, 0, 1.5707963267948966};   // default: room frame = sensor frame
  bool mirror = false;           // sensor mounted upside down: swap left and right
  std::vector<Point> walls;      // empty = no walls drawn; the edge of the radar's view is the way out
  std::vector<Zone> zones;
  TrackerOptions tracker;
};

struct Visit {
  int person;                    // tracker id, unique for this Room's lifetime
  int zone_id;                   // 0 = the room itself
  int64_t start, end;            // epoch ms
};

struct Time {
  int64_t occupied_ms = 0;       // time with at least one person
  int64_t person_ms = 0;         // summed over people
};

class Room {
 public:
  // Tunables, as in building.js.
  static constexpr int64_t FRESH_MS = 300;          // a frame counts toward the picture for this long
  static constexpr int64_t LIVE_MS = 2000;          // no frame for this long = room is blind
  static constexpr int64_t BLIND_RESET_MS = 60000;  // blind this long = end everyone's visit
  static constexpr int64_t MAX_TICK_MS = 5000;      // longer gaps between ticks are not counted
  static constexpr int64_t MIN_VISIT_MS = 3000;     // shorter visits are noise (walking through)
  static constexpr double ROOM_MARGIN_MM = 400;     // detections this far outside the walls still count
  static constexpr double FOV_RAD = 60 * 3.141592653589793 / 180;
  static constexpr double RANGE_MM = 8000;
  static constexpr double HEAT_CELL_MM = 200;      // heatmap resolution (building.js HEAT_CELL_MM)
  static constexpr int64_t REENTRY_MS = 30000;      // lost mid-room and seen again nearby = the same visit
  static constexpr double REENTRY_MM = 2000;

  explicit Room(const RoomLayout &layout);

  // A radar frame: detections in the sensor's own frame (mm, mm/s).
  void ingest(const std::vector<Detection> &sensor_dets, int64_t now);
  // Advance to `now`: run the tracker and account the elapsed time. Call every 100 ms.
  void tick(int64_t now);
  // End everyone's visit (e.g. before a layout change or a restart).
  void shutdown(int64_t now);

  bool live(int64_t now) const { return has_frame_ && now - last_frame_at_ < LIVE_MS; }
  std::vector<const Track *> people() const { return tracker_.people(); }
  const RoomLayout &layout() const { return layout_; }

  // Results since the last take_*: finished visits, and time accumulated (room and per area zone).
  std::vector<Visit> take_visits() { std::vector<Visit> v; v.swap(visits_); return v; }
  Time take_room_time() { Time t = room_time_; room_time_ = {}; return t; }
  std::map<int, Time> take_zone_time() { std::map<int, Time> z; z.swap(zone_time_); return z; }
  // Person-time per heatmap cell (cell = floor(mm / HEAT_CELL_MM)), as building.js accounts it.
  std::map<std::pair<int, int>, int64_t> take_heat() { std::map<std::pair<int, int>, int64_t> h; h.swap(heat_); return h; }

 protected:
  struct Open {
    int person;                                   // the track id the visit started with
    int64_t start;
    std::vector<std::pair<int, int64_t>> zones;   // zone id -> entered at, in order entered
  };

  bool is_exit_(double x, double y) const;
  void account_(int64_t now, int64_t dt);
  void end_track_(int id, int64_t end, bool discard);
  void end_all_(int64_t end, Reason reason);
  void close_visit_(int person, int zone_id, int64_t start, int64_t end);
  void park_(const Track &t, int64_t end);
  bool resume_(const Track &t, int64_t now, Open &out);
  void expire_parked_(int64_t now);
  void close_parked_();

  struct Parked {
    int person;
    int64_t start, end;
    double x, y;
  };

  RoomLayout layout_;
  Tracker tracker_;
  std::vector<Detection> latest_;
  int64_t latest_at_ = 0;
  bool has_latest_ = false;
  int64_t last_frame_at_ = 0;
  bool has_frame_ = false;
  int64_t last_tick_ = 0;
  bool has_tick_ = false;
  std::map<int, Open> open_;                      // track id -> open visit
  std::vector<Parked> parked_;                    // visits of people lost mid-room, waiting REENTRY_MS
  std::vector<Visit> visits_;
  Time room_time_;
  std::map<int, Time> zone_time_;
  std::map<std::pair<int, int>, int64_t> heat_;
};

}  // namespace presence
