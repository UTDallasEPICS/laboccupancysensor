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
  const auto events = tracker_.step(dets, now, [this](double x, double y) { return is_exit_(x, y); });
  for (const auto &ev : events) {
    if (ev.type == TrackEvent::ENTER) open_[ev.track.id] = Open{now, {}};
    else end_track_(ev.track.id, ev.reason == Reason::TIMEOUT ? ev.track.last_seen : now, ev.reason == Reason::DUPLICATE);
  }
  if (dt > 0) account_(now, dt);
}

void Room::shutdown(int64_t now) {
  std::vector<int> ids;
  for (const Track *t : tracker_.people()) ids.push_back(t->id);
  for (int id : ids) end_track_(id, now, false);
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
    auto open = open_.find(t->id);
    for (const auto &z : layout_.zones) {
      if (z.exit) continue;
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
        close_visit_(t->id, z.id, it->second, now);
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
  for (const auto &z : open.zones) close_visit_(id, z.first, z.second, end);
  close_visit_(id, 0, open.start, end);
}

void Room::end_all_(int64_t end, Reason reason) {
  for (const auto &ev : tracker_.clear(reason)) end_track_(ev.track.id, end, false);
}

void Room::close_visit_(int person, int zone_id, int64_t start, int64_t end) {
  if (end - start >= MIN_VISIT_MS) visits_.push_back({person, zone_id, start, end});
}

}  // namespace presence
