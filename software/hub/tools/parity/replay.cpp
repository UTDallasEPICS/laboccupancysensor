// Desktop replay of a recording through the on-board tracker (esphome/components/presence), printing the
// result as JSON for compare.js to check against the JavaScript hub. Built and run by compare.js:
//   c++ -std=c++17 -O2 -I esphome/components/presence hub/tools/parity/replay.cpp \
//       esphome/components/presence/{tracker,room}.cpp -o presence-replay
//   presence-replay <layout.txt> <recording.jsonl>
//   presence-replay <layout.txt> <recording.jsonl> --batches <unit> <every_ms>
//     instead of the summary, print the upload batches a unit would send (one JSON per line), every
//     <every_ms> of recording time, through the same Batcher the firmware uses.
//
// layout.txt, one directive per line (written by compare.js):
//   pose <x> <y> <phi>      | nopose
//   mirror <0|1>
//   maxHoldMs <ms>
//   walls <x> <y> <x> <y> ...
//   zone <id> <area|exit|ignore> <x> <y> ...
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>

#include "batcher.h"
#include "room.h"

using namespace presence;

// JavaScript Number(str) for the values that appear in RD03R lines.
static double js_number(std::string s) {
  size_t a = s.find_first_not_of(" \t\r\n"), b = s.find_last_not_of(" \t\r\n");
  if (a == std::string::npos) return 0;
  s = s.substr(a, b - a + 1);
  char *end = nullptr;
  const double v = std::strtod(s.c_str(), &end);
  if (*end != '\0' || s == "nan" || s == "inf" || s == "-inf") return NAN;
  return v;
}

// Port of parseLine in shared/tracker.js (frames only).
static bool parse_frame(const std::string &line, std::vector<Detection> &dets) {
  if (line.find("RDID,") != std::string::npos) return false;
  size_t off = 0, i = line.find("RD03R,");
  if (i == std::string::npos) { i = line.find("RD03D,"); off = 1; }
  if (i == std::string::npos) return false;
  std::string rest = line.substr(i + 6);
  size_t a = rest.find_first_not_of(" \t\r\n"), b = rest.find_last_not_of(" \t\r\n");
  rest = a == std::string::npos ? "" : rest.substr(a, b - a + 1);
  std::vector<double> f;
  size_t start = 0;
  while (true) {
    size_t comma = rest.find(',', start);
    std::string tok = rest.substr(start, comma == std::string::npos ? std::string::npos : comma - start);
    f.push_back(tok == "nan" ? NAN : js_number(tok));
    if (comma == std::string::npos) break;
    start = comma + 1;
  }
  if (f.size() < off + 9) return false;
  dets.clear();
  for (int s = 0; s < 3; s++) {
    const double x = f[off + s * 3], y = f[off + s * 3 + 1], speed = f[off + s * 3 + 2];
    if (std::isfinite(x) && std::isfinite(y) && !(x == 0 && y == 0)) dets.push_back({x, y, speed});
  }
  return true;
}

// Minimal reader for the recorder's {"t":…,"s":"…","l":"…"} lines.
static bool parse_record(const std::string &row, int64_t &t, std::string &l) {
  size_t p = row.find("\"t\":");
  if (p == std::string::npos) return false;
  t = std::strtoll(row.c_str() + p + 4, nullptr, 10);
  p = row.find("\"l\":\"");
  if (p == std::string::npos) return false;
  l.clear();
  for (size_t i = p + 5; i < row.size(); i++) {
    char c = row[i];
    if (c == '"') return true;
    if (c == '\\' && i + 1 < row.size()) {
      char e = row[++i];
      if (e == 'u' && i + 4 < row.size()) { l += (char) std::strtol(row.substr(i + 1, 4).c_str(), nullptr, 16); i += 4; }
      else l += e == 'n' ? '\n' : e == 't' ? '\t' : e == 'r' ? '\r' : e;
    } else {
      l += c;
    }
  }
  return false;   // torn last line
}

static RoomLayout read_layout(const char *path) {
  RoomLayout lay;
  std::ifstream in(path);
  std::string line;
  while (std::getline(in, line)) {
    std::istringstream ss(line);
    std::string k;
    ss >> k;
    auto points = [&](std::vector<Point> &out) {
      std::string xs, ys;
      while (ss >> xs >> ys) out.push_back({std::strtod(xs.c_str(), nullptr), std::strtod(ys.c_str(), nullptr)});
    };
    if (k == "pose") {
      std::string x, y, phi;
      ss >> x >> y >> phi;
      lay.has_pose = true;
      lay.pose = {std::strtod(x.c_str(), nullptr), std::strtod(y.c_str(), nullptr), std::strtod(phi.c_str(), nullptr)};
    } else if (k == "nopose") {
      lay.has_pose = false;
    } else if (k == "mirror") {
      int m; ss >> m; lay.mirror = m != 0;
    } else if (k == "maxHoldMs") {
      long long ms; ss >> ms; lay.tracker.max_hold_ms = ms;
    } else if (k == "walls") {
      points(lay.walls);
    } else if (k == "zone") {
      Zone z; std::string kind;
      ss >> z.id >> kind;
      z.exit = kind == "exit";
      z.ignore = kind == "ignore";
      points(z.polygon);
      lay.zones.push_back(z);
    }
  }
  return lay;
}

static int run_batches(Room &room, std::ifstream &in, const char *unit, int64_t every) {
  Batcher batcher(unit, 1);
  std::string row, l;
  std::vector<Detection> dets;
  bool started = false;
  int64_t next = 0, last = 0, due = 0;
  auto flush = [&](int64_t now) {
    while (!batcher.empty()) std::printf("%s\n", batcher.take(now, 0, "replay", "", 64).c_str());
  };
  while (std::getline(in, row)) {
    int64_t t;
    if (row.find_first_not_of(" \t\r") == std::string::npos || !parse_record(row, t, l)) continue;
    if (!started) { next = t; due = t + every; started = true; }
    last = t;
    while (next <= t) {
      room.tick(next);
      batcher.collect(room, next);
      if (next >= due) { flush(next); due = next + every; }
      next += 100;
    }
    if (parse_frame(l, dets)) room.ingest(dets, t);
  }
  if (started) {
    room.tick(last + 100);
    room.shutdown(last + 100);
    batcher.collect(room, last + 100);
    flush(last + 100);
  }
  return 0;
}

int main(int argc, char **argv) {
  if (argc != 3 && !(argc == 6 && std::strcmp(argv[3], "--batches") == 0)) {
    std::fprintf(stderr, "usage: presence-replay <layout.txt> <recording.jsonl> [--batches <unit> <every_ms>]\n");
    return 1;
  }
  Room room(read_layout(argv[1]));
  std::ifstream in(argv[2]);
  if (!in) { std::fprintf(stderr, "can't read %s\n", argv[2]); return 1; }
  if (argc == 6) return run_batches(room, in, argv[4], std::strtoll(argv[5], nullptr, 10));

  // Same clock as hub/src/replay.js: tick every 100 ms of recording time, ticks due at or before a frame
  // run before it.
  std::string row, l;
  std::vector<Detection> dets;
  bool started = false;
  int64_t next = 0, last = 0, frames = 0;
  Time room_time;
  std::map<int, Time> zone_time;
  std::map<std::pair<int, int>, int64_t> heat;
  std::vector<Visit> visits;
  auto drain = [&]() {
    for (auto &[cell, ms] : room.take_heat()) heat[cell] += ms;
    for (auto &v : room.take_visits()) visits.push_back(v);
    Time t = room.take_room_time();
    room_time.occupied_ms += t.occupied_ms; room_time.person_ms += t.person_ms;
    for (auto &[id, zt] : room.take_zone_time()) { zone_time[id].occupied_ms += zt.occupied_ms; zone_time[id].person_ms += zt.person_ms; }
  };
  while (std::getline(in, row)) {
    int64_t t;
    if (row.find_first_not_of(" \t\r") == std::string::npos || !parse_record(row, t, l)) continue;
    if (!started) { next = t; started = true; }
    last = t;
    while (next <= t) { room.tick(next); next += 100; }
    if (parse_frame(l, dets)) { room.ingest(dets, t); frames++; }
    drain();
  }
  if (started) { room.tick(last + 100); room.shutdown(last + 100); }
  drain();

  std::printf("{\"frames\":%lld,\"occupiedMs\":%lld,\"personMs\":%lld,\"zones\":{", (long long) frames,
              (long long) room_time.occupied_ms, (long long) room_time.person_ms);
  bool first = true;
  for (auto &[id, zt] : zone_time) {
    std::printf("%s\"%d\":[%lld,%lld]", first ? "" : ",", id, (long long) zt.occupied_ms, (long long) zt.person_ms);
    first = false;
  }
  std::printf("},\"visits\":[");
  for (size_t i = 0; i < visits.size(); i++)
    std::printf("%s[%d,%d,%lld,%lld]", i ? "," : "", visits[i].person, visits[i].zone_id, (long long) visits[i].start,
                (long long) visits[i].end);
  std::printf("],\"heat\":{");
  first = true;
  for (auto &[cell, ms] : heat) {
    std::printf("%s\"%d,%d\":%lld", first ? "" : ",", cell.first, cell.second, (long long) ms);
    first = false;
  }
  std::printf("}}\n");
  return 0;
}
