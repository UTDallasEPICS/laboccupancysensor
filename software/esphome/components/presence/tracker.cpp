// Port of shared/tracker.js. Comments there explain the reasoning; this file mirrors its structure so the
// two can be read side by side. Evaluation order matters for bit-identical results, so expressions are
// kept in the same form as the JavaScript.
#include "tracker.h"

#include <algorithm>
#include <cmath>

namespace presence {

bool is_moving(double speed) {
  if (!std::isfinite(speed) || speed == 0) return false;
  const double a = std::fabs(speed);
  return a != 2480 && a != 2560;
}

const char *reason_name(Reason r) {
  switch (r) {
    case Reason::EXIT: return "exit";
    case Reason::LOST: return "lost";
    case Reason::TIMEOUT: return "timeout";
    case Reason::CLUTTER: return "clutter";
    case Reason::DUPLICATE: return "duplicate";
    case Reason::BLIND: return "blind";
    case Reason::RESET: return "reset";
    default: return "";
  }
}

static TrackEvent enter_event(const Track &t) { return {TrackEvent::ENTER, t, Reason::NONE}; }
static TrackEvent leave_event(const Track &t, Reason r) { return {TrackEvent::LEAVE, t, r}; }

std::vector<TrackEvent> Tracker::step(std::vector<Detection> all_dets, int64_t now, const ExitFn &is_exit) {
  const TrackerOptions &o = o_;
  std::vector<TrackEvent> events;

  // A detection identical to one in the previous frame is the radar repeating itself, not a new measurement.
  for (auto &d : all_dets) {
    d.frozen = false;
    for (const auto &p : prev_)
      if (p.first == d.x && p.second == d.y) { d.frozen = true; break; }
  }
  prev_.clear();
  for (const auto &d : all_dets) prev_.emplace_back(d.x, d.y);
  std::vector<Detection> dets = learn_clutter_(all_dets, now);

  struct Pair { double dist; size_t ti, di; };
  std::vector<Pair> pairs;
  for (size_t ti = 0; ti < tracks_.size(); ti++) {
    const Track &t = tracks_[ti];
    const Point p = predict_(t, now);
    const double gate = t.confirmed
        ? std::min(o.max_gate_mm, o.gate_mm + (o.reacquire_mm_per_s * (double) std::max<int64_t>(0, now - t.last_seen - 100)) / 1000)
        : o.birth_gate_mm;
    for (size_t di = 0; di < dets.size(); di++) {
      const Detection &d = dets[di];
      const double dist = std::min(std::hypot(d.x - p.x, d.y - p.y), std::hypot(d.x - t.x, d.y - t.y));
      if (dist <= (is_moving(d.speed) ? gate : std::min(gate, o.gate_mm))) pairs.push_back({dist, ti, di});
    }
  }
  std::stable_sort(pairs.begin(), pairs.end(), [](const Pair &a, const Pair &b) { return a.dist < b.dist; });
  std::vector<bool> used_t(tracks_.size(), false), used_d(dets.size(), false);
  for (const auto &pr : pairs) {
    if (used_t[pr.ti] || used_d[pr.di]) continue;
    used_t[pr.ti] = used_d[pr.di] = true;
    update_(tracks_[pr.ti], dets[pr.di], now, events);
  }

  std::vector<Track> survivors;
  survivors.reserve(tracks_.size() + dets.size());
  for (size_t ti = 0; ti < tracks_.size(); ti++) {
    Track &t = tracks_[ti];
    if (used_t[ti]) { survivors.push_back(t); continue; }
    t.detected = false;
    if (!t.confirmed) {
      t.frames++;
      maybe_confirm_(t, now, events);   // a still candidate can qualify on time alone
      if (t.confirmed || ++t.misses <= (t.still ? 5 : 2)) survivors.push_back(t);
      continue;
    }
    const int64_t lost_for = now - t.last_seen;
    if (lost_for >= o.exit_grace_ms && is_exit(t.x, t.y)) { events.push_back(leave_event(t, Reason::EXIT)); continue; }
    if (!t.last_still && lost_for >= o.lost_walking_ms) { events.push_back(leave_event(t, Reason::LOST)); continue; }
    if (o.max_hold_ms > 0 && lost_for >= o.max_hold_ms) { events.push_back(leave_event(t, Reason::TIMEOUT)); continue; }
    if (is_clutter_(t.x, t.y, now)) { events.push_back(leave_event(t, Reason::CLUTTER)); continue; }
    survivors.push_back(t);
  }

  // A walker gone unseen while another walking track is being detected within their reach is that same
  // person followed twice. Keep the detected one.
  for (int i = (int) survivors.size() - 1; i >= 0; i--) {
    const Track &t = survivors[i];
    if (!t.confirmed || t.detected || t.last_still || now - t.last_seen < o.duplicate_after_ms) continue;
    const double reach = o.gate_mm + (o.max_speed_mm_s * (double) (now - t.last_seen)) / 1000;
    bool dup = false;
    for (int j = 0; j < (int) survivors.size() && !dup; j++) {
      const Track &u = survivors[j];
      dup = j != i && u.confirmed && u.detected && !u.last_still && std::hypot(u.x - t.x, u.y - t.y) <= reach;
    }
    if (dup) {
      events.push_back(leave_event(t, Reason::DUPLICATE));
      survivors.erase(survivors.begin() + i);
    }
  }

  for (size_t di = 0; di < dets.size(); di++) {
    if (used_d[di]) continue;
    const Detection &d = dets[di];
    if (!is_moving(d.speed)) {
      // A live (wobbling) still report away from everyone known: maybe someone already sitting there.
      if (d.frozen) continue;
      bool near_someone = false;
      for (const auto &t : survivors)
        if (std::hypot(d.x - t.x, d.y - t.y) < o.gate_mm) { near_someone = true; break; }
      if (near_someone) continue;
      Track c{};
      c.id = next_id_++; c.x = d.x; c.y = d.y; c.speed = d.speed; c.still = true;
      c.hits = 1; c.live = 1; c.moving_hits = 0; c.frames = 1; c.need_hits = o.birth_hits; c.misses = 0; c.still_hits = 1;
      c.born = now; c.last_seen = now;
      survivors.push_back(c);
      continue;
    }
    // A walker the radar lost is about to be dropped anyway; a new moving detection they could have reached
    // in the meantime is far more likely them than a new arrival.
    int lost = -1;
    double lost_dist = 0;
    for (size_t k = 0; k < survivors.size(); k++) {
      const Track &t = survivors[k];
      if (!t.confirmed || t.detected || t.last_still) continue;
      const double dist = std::hypot(d.x - t.x, d.y - t.y);
      const double reach = o.gate_mm + (o.max_speed_mm_s * (double) (now - t.last_seen)) / 1000;
      if (dist <= reach && (lost < 0 || dist < lost_dist)) { lost = (int) k; lost_dist = dist; }
    }
    if (lost >= 0) { update_(survivors[lost], d, now, events); continue; }
    bool seen_twice = false, crowded = false;
    for (const auto &t : survivors) {
      if (!t.confirmed) continue;
      const double m = std::hypot(d.x - t.x, d.y - t.y);
      if (m < o.merge_mm) seen_twice = true;
      if (t.detected && is_moving(t.speed) && m < o.crowded_mm) crowded = true;
    }
    if (seen_twice) continue;   // that person seen twice
    Track c{};
    c.id = next_id_++; c.x = d.x; c.y = d.y; c.speed = d.speed;
    c.hits = 1; c.moving_hits = 1; c.live = 1; c.frames = 1; c.need_hits = crowded ? o.crowded_birth_hits : o.birth_hits;
    c.misses = 0; c.born = now; c.last_seen = now;
    survivors.push_back(c);
  }
  tracks_ = std::move(survivors);
  merge_duplicates_(now, events);
  return events;
}

std::vector<TrackEvent> Tracker::clear(Reason reason) {
  std::vector<TrackEvent> events;
  for (const auto &t : tracks_)
    if (t.confirmed) events.push_back(leave_event(t, reason));
  tracks_.clear();
  return events;
}

std::vector<const Track *> Tracker::people() const {
  std::vector<const Track *> out;
  for (const auto &t : tracks_)
    if (t.confirmed) out.push_back(&t);
  return out;
}

int64_t Tracker::cell_(double v) const { return (int64_t) std::floor(v / o_.clutter_cell_mm); }

uint64_t Tracker::cell_key_(int64_t cx, int64_t cy) {
  return ((uint64_t) (uint32_t) (int32_t) cx << 32) | (uint64_t) (uint32_t) (int32_t) cy;
}

// Static-clutter map. Each cell remembers since when it has reported only still detections; any movement
// nearby restarts that. Returns the detections that aren't clutter.
std::vector<Detection> Tracker::learn_clutter_(std::vector<Detection> &dets, int64_t now) {
  const double c = o_.clutter_cell_mm;
  for (const auto &d : dets) {
    const bool moving = is_moving(d.speed);
    if (moving || !d.frozen) {   // movement or a live wobble: something real is here
      const int r = moving ? 2 : 0;
      for (int dx = -r; dx <= r; dx++)
        for (int dy = -r; dy <= r; dy++) clutter_.erase(cell_key_(cell_(d.x + dx * c), cell_(d.y + dy * c)));
      continue;
    }
    const uint64_t k = cell_key_(cell_(d.x), cell_(d.y));
    auto it = clutter_.find(k);
    if (it == clutter_.end() || now - it->second.last > 2000) clutter_[k] = {now, now};
    else it->second.last = now;
  }
  if (clutter_.size() > 2000) {
    for (auto it = clutter_.begin(); it != clutter_.end();) {
      if (now - it->second.last > 600000) it = clutter_.erase(it);
      else ++it;
    }
  }
  std::vector<Detection> out;
  for (const auto &d : dets)
    if (is_moving(d.speed) || !is_clutter_(d.x, d.y, now)) out.push_back(d);
  return out;
}

bool Tracker::is_clutter_(double x, double y, int64_t now) const {
  const int64_t cx = cell_(x), cy = cell_(y);
  for (int dx = -1; dx <= 1; dx++)
    for (int dy = -1; dy <= 1; dy++) {
      auto it = clutter_.find(cell_key_(cx + dx, cy + dy));
      if (it != clutter_.end() && now - it->second.last < 2000 && now - it->second.since >= o_.clutter_ms) return true;
    }
  return false;
}

// Where a track should be now: coast along its velocity, fading out over the first second of absence.
Point Tracker::predict_(const Track &t, int64_t now) const {
  const double dt = (double) std::min<int64_t>(now - t.last_seen, 1000) / 1000, coast = dt - (dt * dt) / 2;
  return {t.x + t.vx * coast, t.y + t.vy * coast};
}

// Alpha-beta update: position follows the measurement, velocity follows the prediction error.
void Tracker::update_(Track &t, const Detection &d, int64_t now, std::vector<TrackEvent> &events) {
  const bool moving = is_moving(d.speed);
  const double dt = std::max(0.05, (double) (now - t.last_seen) / 1000);
  const Point p = predict_(t, now);
  const double rx = d.x - p.x, ry = d.y - p.y;
  if (moving) {
    t.x = p.x + 0.6 * rx; t.y = p.y + 0.6 * ry;
    t.vx = t.vx + (0.1 * rx) / dt; t.vy = t.vy + (0.1 * ry) / dt;
    const double v = std::hypot(t.vx, t.vy);
    if (v > o_.max_speed_mm_s) { t.vx *= o_.max_speed_mm_s / v; t.vy *= o_.max_speed_mm_s / v; }
  } else {
    t.x = p.x + 0.3 * rx; t.y = p.y + 0.3 * ry;   // damp jitter while still
    t.vx = t.vx * 0.5; t.vy = t.vy * 0.5;
  }
  t.still_hits = moving ? 0 : t.still_hits + 1;
  t.speed = d.speed; t.last_seen = now; t.detected = true; t.misses = 0;
  // "Stopped" takes sustained still reports: one stray match to a static reflection doesn't count.
  t.last_still = t.still_hits >= o_.stopped_hits;
  if (t.confirmed) return;
  t.frames++;
  if (!d.frozen) t.live++;
  if (moving) t.moving_hits++;
  t.hits++;
  maybe_confirm_(t, now, events);
}

// A candidate becomes a person by moving consistently, or by staying put for several seconds with live
// (wobbling, not frozen) reports, whichever comes first.
void Tracker::maybe_confirm_(Track &t, int64_t now, std::vector<TrackEvent> &events) {
  const double seen_ratio = (double) t.hits / t.frames;
  const bool by_movement = t.moving_hits >= t.need_hits && seen_ratio >= o_.birth_hit_ratio;
  const bool by_stillness = now - t.born >= o_.still_birth_ms && seen_ratio >= o_.birth_hit_ratio && t.live >= 0.5 * t.hits;
  if (!by_movement && !by_stillness) return;
  t.confirmed = true; t.born = now;
  t.last_still = by_stillness || t.last_still;
  events.push_back(enter_event(t));
}

void Tracker::merge_duplicates_(int64_t now, std::vector<TrackEvent> &events) {
  std::vector<size_t> conf;
  for (size_t i = 0; i < tracks_.size(); i++)
    if (tracks_[i].confirmed) conf.push_back(i);
  std::vector<int> drop;   // track ids, in the order first marked (a JS Set)
  for (size_t i = 0; i < conf.size(); i++)
    for (size_t j = i + 1; j < conf.size(); j++) {
      Track &a = tracks_[conf[i]], &b = tracks_[conf[j]];
      Track &young = a.born <= b.born ? b : a;
      if (std::hypot(a.x - b.x, a.y - b.y) >= o_.merge_mm) { young.has_close_since = false; continue; }
      if (!young.has_close_since) { young.has_close_since = true; young.close_since = now; }
      if (now - young.close_since >= o_.merge_ms && std::find(drop.begin(), drop.end(), young.id) == drop.end())
        drop.push_back(young.id);
    }
  if (drop.empty()) return;
  for (int id : drop)
    for (const auto &t : tracks_)
      if (t.id == id) { events.push_back(leave_event(t, Reason::DUPLICATE)); break; }
  tracks_.erase(std::remove_if(tracks_.begin(), tracks_.end(),
                               [&](const Track &t) { return std::find(drop.begin(), drop.end(), t.id) != drop.end(); }),
                tracks_.end());
}

}  // namespace presence
