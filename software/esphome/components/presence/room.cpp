// Port of the single-sensor path through hub/src/building.js. See that file for the reasoning.
#include "room.h"

#include <algorithm>
#include <cmath>

namespace presence {

Room::Room(const RoomLayout &layout) : layout_(layout), tracker_(layout.tracker) {}

void Room::ingest(const std::vector<Detection> &sensor_dets, int64_t now) {
  if (!layout_.has_pose) return;
  latest_.clear();
  for (const auto &d : sensor_dets) {
    const Point p = sensor_to_room({layout_.mirror ? -d.x : d.x, d.y}, layout_.pose);
    if (!layout_.walls.empty() && !in_polygon(layout_.walls, p.x, p.y) &&
        !(dist_to_polygon(layout_.walls, p.x, p.y) < ROOM_MARGIN_MM))
      continue;
    if (std::any_of(layout_.zones.begin(), layout_.zones.end(),
                    [&](const Zone &z) { return z.ignore && in_polygon(z.polygon, p.x, p.y); }))
      continue;
    latest_.push_back({p.x, p.y, d.speed});
  }
  latest_at_ = now;
  has_latest_ = true;
  last_frame_at_ = now;
  has_frame_ = true;
}

void Room::tick(int64_t now) {
  const bool is_live = live(now);
  const int64_t dt = !has_tick_ ? 0 : std::min(now - last_tick_, MAX_TICK_MS);
  last_tick_ = now;
  has_tick_ = true;
  if (!is_live) {
    if (!tracker_.people().empty() && has_frame_ && now - last_frame_at_ > BLIND_RESET_MS)
      end_all_(last_frame_at_, Reason::BLIND);
    return;
  }
  std::vector<Detection> dets;
  if (has_latest_ && now - latest_at_ <= FRESH_MS) dets = latest_;
  expire_parked_(now);
  const auto events = tracker_.step(dets, now, [this](double x, double y) { return is_exit_(x, y); });
  for (const auto &ev : events) {
    if (ev.type == TrackEvent::ENTER) {
      Open o;
      if (!resume_(ev.track, now, o)) o = Open{ev.track.id, now, {}};
      open_[ev.track.id] = o;
    } else if (ev.reason == Reason::LOST) {
      park_(ev.track, now);
    } else {
      end_track_(ev.track.id, ev.reason == Reason::TIMEOUT ? ev.track.last_seen : now, ev.reason == Reason::DUPLICATE);
    }
  }
  if (dt > 0) account_(now, dt);
}

void Room::shutdown(int64_t now) {
  std::vector<int> ids;
  for (const Track *t : tracker_.people()) ids.push_back(t->id);
  for (int id : ids) end_track_(id, now, false);
  close_parked_();
}

bool Room::is_exit_(double x, double y) const {
  for (const auto &z : layout_.zones)
    if (z.exit && in_polygon(z.polygon, x, y)) return true;
  if (!layout_.walls.empty()) return !in_polygon(layout_.walls, x, y);
  // No walls drawn: the edge of what the sensor can see is the way out.
  if (!layout_.has_pose) return true;
  const Point p = room_to_sensor({x, y}, layout_.pose);
  const bool seen = std::fabs(std::atan2(p.x, p.y)) < FOV_RAD - 0.17 && std::hypot(p.x, p.y) < RANGE_MM - 700;
  return !seen;
}

void Room::account_(int64_t now, int64_t dt) {
  const auto people = tracker_.people();
  if (!people.empty()) {
    room_time_.occupied_ms += dt;
    room_time_.person_ms += dt * (int64_t) people.size();
  }
  std::map<int, int> per_zone;
  std::vector<int> per_zone_order;   // building.js sums zones in the order first counted
  for (const Track *t : people) {
    heat_[{(int) std::floor(t->x / HEAT_CELL_MM), (int) std::floor(t->y / HEAT_CELL_MM)}] += dt;
    auto open = open_.find(t->id);
    for (const auto &z : layout_.zones) {
      if (z.exit || z.ignore) continue;
      const bool inside = in_polygon(z.polygon, t->x, t->y);
      if (inside) {
        if (!per_zone.count(z.id)) per_zone_order.push_back(z.id);
        per_zone[z.id]++;
      }
      if (open == open_.end()) continue;
      auto &zs = open->second.zones;
      auto it = std::find_if(zs.begin(), zs.end(), [&](const std::pair<int, int64_t> &e) { return e.first == z.id; });
      if (inside && it == zs.end()) zs.emplace_back(z.id, now);
      else if (!inside && it != zs.end()) {
        close_visit_(open->second.person, z.id, it->second, now);
        zs.erase(it);
      }
    }
  }
  for (int id : per_zone_order) {
    Time &zt = zone_time_[id];
    zt.occupied_ms += dt;
    zt.person_ms += dt * per_zone[id];
  }
}

void Room::end_track_(int id, int64_t end, bool discard) {
  auto it = open_.find(id);
  if (it == open_.end()) return;
  const Open open = it->second;
  open_.erase(it);
  if (discard) return;
  for (const auto &z : open.zones) close_visit_(open.person, z.first, z.second, end);
  close_visit_(open.person, 0, open.start, end);
}

void Room::end_all_(int64_t end, Reason reason) {
  for (const auto &ev : tracker_.clear(reason)) end_track_(ev.track.id, end, false);
  close_parked_();
}

void Room::park_(const Track &t, int64_t end) {
  auto it = open_.find(t.id);
  if (it == open_.end()) return;
  const Open open = it->second;
  open_.erase(it);
  for (const auto &z : open.zones) close_visit_(open.person, z.first, z.second, end);
  parked_.push_back({open.person, open.start, end, t.x, t.y});
}

bool Room::resume_(const Track &t, int64_t now, Open &out) {
  int best = -1;
  double best_d = INFINITY;
  for (size_t i = 0; i < parked_.size(); i++) {
    const Parked &p = parked_[i];
    const double d = std::hypot(t.x - p.x, t.y - p.y);
    if (now - p.end <= REENTRY_MS && d <= REENTRY_MM && d < best_d) { best = (int) i; best_d = d; }
  }
  if (best < 0) return false;
  out = Open{parked_[best].person, parked_[best].start, {}};
  parked_.erase(parked_.begin() + best);
  return true;
}

void Room::expire_parked_(int64_t now) {
  std::vector<Parked> keep;
  for (const auto &p : parked_) {
    if (now - p.end <= REENTRY_MS) keep.push_back(p);
    else close_visit_(p.person, 0, p.start, p.end);
  }
  parked_.swap(keep);
}

void Room::close_parked_() {
  for (const auto &p : parked_) close_visit_(p.person, 0, p.start, p.end);
  parked_.clear();
}

void Room::close_visit_(int person, int zone_id, int64_t start, int64_t end) {
  if (end - start >= MIN_VISIT_MS) visits_.push_back({person, zone_id, start, end});
}

}  // namespace presence
