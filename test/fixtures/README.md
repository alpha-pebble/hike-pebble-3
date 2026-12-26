# Fixtures

Two real recorded hikes, kept because every important bug in this project was found by
replaying real data rather than synthetic data:

- `autofinish-miss.gpx`: the walk where auto-finish never armed.
- `jitter-speed.gpx`: a glitchy recording with speed spikes and 0.0 m altitudes.
- `*.dem.json`: terrain model elevations for those tracks, one value per track point, the
  reference the gain tests compare against.

**Anonymised.** The tracks were moved to the middle of the ocean, turned, mirrored, and given
another date. Distances, speeds and elevation gain are what they were. The `.dem.json` arrays
describe the original terrain, so do not regenerate them from these coordinates.
