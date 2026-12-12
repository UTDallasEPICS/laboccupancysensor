#pragma once
// Geometry for the on-board tracker: a port of the parts of shared/geometry.js it needs. All lengths in mm.
//
//   sensor frame  +y = straight out of the radar, +x = to the radar's right (as it looks out)
//   room frame    a floor plan, +y up. A sensor's pose {x, y, phi} places it in the room: phi is the
//                 direction of the sensor's +y, in radians.
//
// Plain C++ with no ESPHome dependency, so it also builds on a desktop for replay/parity testing.

#include <cmath>
#include <vector>

namespace presence {

struct Point {
  double x, y;
};

struct Pose {
  double x, y, phi;
};

inline Point sensor_to_room(Point p, const Pose &pose) {
  const double fx = std::cos(pose.phi), fy = std::sin(pose.phi);
  return {pose.x + p.x * fy + p.y * fx, pose.y - p.x * fx + p.y * fy};
}

inline Point room_to_sensor(Point p, const Pose &pose) {
  const double fx = std::cos(pose.phi), fy = std::sin(pose.phi), dx = p.x - pose.x, dy = p.y - pose.y;
  return {dx * fy - dy * fx, dx * fx + dy * fy};
}

inline bool in_polygon(const std::vector<Point> &poly, double x, double y) {
  bool inside = false;
  for (size_t i = 0, j = poly.size() - 1; i < poly.size(); j = i++) {
    const Point &a = poly[i], &b = poly[j];
    if ((a.y > y) != (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

// Distance from (x, y) to the nearest edge of the polygon.
inline double dist_to_polygon(const std::vector<Point> &poly, double x, double y) {
  double best = INFINITY;
  for (size_t i = 0; i < poly.size(); i++) {
    const Point &a = poly[i], &b = poly[(i + 1) % poly.size()];
    const double dx = b.x - a.x, dy = b.y - a.y;
    double len = std::hypot(dx, dy);
    if (len == 0) len = 1;
    const double t = std::fmax(0.0, std::fmin(1.0, ((x - a.x) * dx + (y - a.y) * dy) / (len * len)));
    const double d = std::hypot(x - (a.x + t * dx), y - (a.y + t * dy));
    if (d < best) best = d;
  }
  return best;
}

}  // namespace presence
