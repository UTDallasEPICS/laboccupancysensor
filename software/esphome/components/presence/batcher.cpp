#include "batcher.h"

#include <cinttypes>
#include <algorithm>
#include <cstdarg>
#include <cstdio>

namespace presence {

static int64_t floor_to(int64_t t, int64_t step) { return (t >= 0 ? t : t - step + 1) / step * step; }

void Batcher::collect(Room &room, int64_t now) {
  for (auto &v : room.take_visits()) visits_.push_back(v);
  const Time rt = room.take_room_time();
  auto zt = room.take_zone_time();
  auto heat = room.take_heat();
  const int people = (int) room.people().size();
  const int64_t minute = floor_to(now, 60000), hour = floor_to(now, 3600000);
  if (rt.occupied_ms || rt.person_ms || !zt.empty() || people) {
    Minute &m = minutes_[minute];
    m.occupied_ms += rt.occupied_ms;
    m.person_ms += rt.person_ms;
    if (people > m.peak) m.peak = people;
    for (auto &[id, t] : zt) { m.zones[id].occupied_ms += t.occupied_ms; m.zones[id].person_ms += t.person_ms; }
  }
  for (auto &[cell, ms] : heat) heat_[{hour, cell.first, cell.second}] += ms;
}

static void appendf(std::string &s, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void appendf(std::string &s, const char *fmt, ...) {
  char buf[160];
  va_list ap;
  va_start(ap, fmt);
  int n = std::vsnprintf(buf, sizeof(buf), fmt, ap);
  va_end(ap);
  if (n > 0) s.append(buf, std::min<size_t>((size_t) n, sizeof(buf) - 1));
}

std::string Batcher::take(int64_t now, int64_t off, const std::string &layout, const std::string &health,
                          size_t max_items, bool uptime_clock) {
  std::string s;
  s.reserve(256 + 48 * std::min(max_items, pending()));
  appendf(s, "{\"v\":1,\"unit\":\"%s\",\"boot\":%" PRIu32 ",\"seq\":%" PRIu32 ",\"sent\":%" PRId64, unit_.c_str(), boot_,
          seq_++, now + off);
  s += ",\"layout\":\"" + layout + "\"";
  if (uptime_clock) s += ",\"clock\":\"uptime\"";
  if (!health.empty()) s += ",\"health\":" + health;
  size_t left = max_items;

  s += ",\"visits\":[";
  size_t n = std::min(left, visits_.size());
  for (size_t i = 0; i < n; i++) {
    const Visit &v = visits_[i];
    appendf(s, "%s{\"zone\":%d,\"person\":%d,\"start\":%" PRId64 ",\"end\":%" PRId64 "}", i ? "," : "", v.zone_id,
            v.person, v.start + off, v.end + off);
  }
  visits_.erase(visits_.begin(), visits_.begin() + n);
  left -= n;

  s += "],\"minutes\":[";
  bool first = true;
  while (left && !minutes_.empty()) {
    auto it = minutes_.begin();
    const Minute &m = it->second;
    appendf(s, "%s{\"t\":%" PRId64 ",\"occupiedMs\":%" PRId64 ",\"personMs\":%" PRId64 ",\"peak\":%d,\"zones\":{",
            first ? "" : ",", it->first + off, m.occupied_ms, m.person_ms, m.peak);
    bool zf = true;
    for (auto &[id, t] : m.zones) {
      appendf(s, "%s\"%d\":[%" PRId64 ",%" PRId64 "]", zf ? "" : ",", id, t.occupied_ms, t.person_ms);
      zf = false;
    }
    s += "}}";
    minutes_.erase(it);
    first = false;
    left--;
  }

  s += "],\"heat\":[";
  first = true;
  while (left && !heat_.empty()) {
    auto it = heat_.begin();
    appendf(s, "%s{\"t\":%" PRId64 ",\"cx\":%d,\"cy\":%d,\"ms\":%" PRId64 "}", first ? "" : ",",
            std::get<0>(it->first) + off, std::get<1>(it->first), std::get<2>(it->first), it->second);
    heat_.erase(it);
    first = false;
    left--;
  }
  s += "]}";
  return s;
}

}  // namespace presence
