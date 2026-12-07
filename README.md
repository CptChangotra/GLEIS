# Concurrency Bahn — Documentation

**[Try the live GLEIS demo on GitHub Pages](https://cptchangotra.github.io/GLEIS/)**

Concurrent railway simulation implemented in Rust (`train-sim-rocket`) using thread-per-zone execution, `mpsc` message passing, conservative promise-based synchronization, and barrier-coordinated termination.  
Achieved **8th Rank** on a Leaderboard with 52 Participants.  
Achieved a Multi-threaded **speedup of 3.78 times** against the single thread implementation.  

<p align="center">
  <img src="resources/gleis.gif" alt="GLEIS: how we converted plain JSONs into running Railway Network Simulators" width="860" />
</p>

## Interactive showcase

On **[the live website](https://cptchangotra.github.io/GLEIS/)**, Choose a rail system to see its raw JSON, then select **Run & visualize** to watch trains move across the map. **View JSON** takes you back to the data. The demo includes the Europe 500 and four-station simulator traces, plus timetable replays for Amtrak, DB Fernverkehr, Berlin U-Bahn, Indian Railways, and Delhi Metro.

The [GitHub Pages workflow](.github/workflows/pages.yml) builds, verifies, and deploys the frontend on pushes to `main`.

### Run locally

To run the same demo locally, use Node.js 18+ and Python 3 from the repository root.

```sh
node web/scripts/build.mjs
python3 -m http.server 4173 --bind 127.0.0.1 --directory web/dist
```

Open `http://127.0.0.1:4173/`.

### Timetable data and maps

The Amtrak, DB Fernverkehr, and Berlin U-Bahn snapshots in `web/data/` cover December 7, 2026. The nationwide Indian Railways replay (September 28, 2026) and Delhi Metro replay (December 29, 2025) use archived community and agency GTFS feeds and include overnight trips where applicable. The replay clock uses the source timetable timezone and marks stops on other days with an offset. Amtrak, Berlin U-Bahn, and Delhi Metro use matched published route shapes where available. Other segments use schematic station connections. In every timetable replay, the position shown between stations is estimated from the schedule.

To regenerate the nationwide India replay, download the August 30, 2026 feed archive and run `python3 web/scripts/prepare-india.py india-gtfs.zip 2026-09-28 web/data/india-railways-2026-09-28.json`. To regenerate the Berlin U-Bahn or Delhi Metro replay, run `python3 web/scripts/prepare-metro.py <berlin|delhi> <gtfs.zip> <YYYY-MM-DD> <output.json>`. Both importers apply the service calendar, retain overnight journeys that overlap the replay day, and exclude entries with invalid stop times or coordinates. [Indian Railways GTFS archive](https://mobilitydatabase.org/feeds/gtfs/mdb-2867)

The build reads both checked-in simulator traces and verifies that the frontend can reconstruct every scheduled journey. Europe 500 uses schematic track connections between city coordinates adapted from [GeoNames](https://www.geonames.org/export/) and country outlines from [Natural Earth](https://www.naturalearthdata.com/). The Berlin U-Bahn and Delhi Metro replays use bundled city basemaps adapted from [OpenStreetMap](https://www.openstreetmap.org/copyright). The map assets are bundled for offline use. To regenerate them, pass the Natural Earth 1:50m Admin 0 countries GeoJSON and GeoNames `cities15000.zip` to `python3 web/scripts/prepare-map.py`, or run `python3 web/scripts/prepare-city-map.py` for the city basemaps.

## Table of Contents

- [Interactive showcase](#interactive-showcase)
- [Dependencies](#dependencies)
- [Parallelization & Zone Architecture](#parallelization--zone-architecture)
  - [Zone Lifecycle](#zone-lifecycle)
  - [Message Passing & Zone State](#message-passing--zone-state)
- [Data-Race Freedom](#data-race-freedom)
- [Promises & Avoiding Deadlocks](#promises--avoiding-deadlocks)
- [Termination](#termination)
- [Trace Output & Statistics](#trace-output--statistics)
- [Defense Feedback Fixes](#defense-feedback-fixes)
  - [1. Termination — Global Barrier (Option 1)](#1-termination--global-barrier-option-1)
  - [2. Improved Promise Handling](#2-improved-promise-handling)

---

## Dependencies

- [`std::sync::mpsc::{channel, Receiver, Sender}`](https://doc.rust-lang.org/std/sync/mpsc/index.html) — Part of the Rust standard library for multi-producer, single-consumer channel communication, providing compile-time thread-safety guarantees.

---

## Parallelization & Zone Architecture

Each `Zone` runs on its own OS thread, executing an independent event loop over its local arrivals and communicating with other zones via message passing (`std::sync::mpsc`).

### Zone Lifecycle

1. Zones are initialized and spawned inside `launch()` with pre-built channels and shared read-only topology data.
2. Each zone thread runs its event loop via `zone.simulate()`.
3. After simulation completes, each thread's results are collected via `zone.into_output()`.

### Message Passing & Zone State

Each `Zone` maintains the following communication and scheduling fields:

- **`receiver`**: The receiving channel (`Receiver<Message>`) for `train_sim_rocket::event::Message`:

  ```rust
  pub enum Message {
      Train(TrainArrival),
      Promise { from_zone: usize, tick: Reverse<Tick> },
      Terminate,
  }
  ```

  *(Note: `Message::Terminate` was later removed as part of the [barrier-based termination fix](#1-termination--global-barrier-option-1).)*

  `handle_message()` processes each variant: pushing incoming `TrainArrival`s onto `arrivals`, updating `neighbour_promises` / `active_promise`, or handling termination.

- **`senders`**: A `Vec` of transmitting channels indexed by zone (`senders[zone_id]` holds the `Sender` for `zone_id`).
- **`out_neighbours`**: A `Vec<(ZoneId, Tick)>` giving the minimum track distance (`propagation`) a zone needs to send a train to each outgoing neighboring zone.
- **`neighbour_promises`**: A `HashMap` tracking the latest promise received from each incoming neighbor (initialized to `0`).
- **`active_promise`**: The upper bound of ticks up to which a zone is permitted to process events. When local progress reaches or passes this bound, the zone announces updated promises.
- **`last_announced_promises`**: Tracks the last promise announced to each outgoing neighbor so redundant updates can be skipped.
- **`arrivals`**: A min-heap (`BinaryHeap`) storing pending `TrainArrival` events ordered by earliest tick.
- **`trains_in_flight`**: A global atomic counter (`Arc<AtomicUsize>`) tracking trains that have not yet reached their final destination.

---

## Data-Race Freedom

- **Immutable shared topology (`Arc<RailwayNetwork>`)**: Built once in `launch()` and shared across threads with `Arc::clone(&network_central)` before spawning. Zone threads only perform read-only access against `RailwayNetwork`.
- **Atomic termination counter (`Arc<AtomicUsize>`)**: `trains_in_flight` is the only shared mutable counter across zones, updated via atomic read-modify-write (RMW) operations, which are data-race free by definition.
- **Share-nothing zone state**: Zone-local mutable state (`arrivals`, `track_states`, `graph`, promise maps) is owned exclusively by each zone thread—no locks or mutexes are used to guard zone state. (A `Mutex<BarrierState>` and `Condvar` are used exclusively inside the global termination barrier introduced in the [defense feedback fixes](#1-termination--global-barrier-option-1).)
- **Compile-time enforcement**: Rust's ownership model and `mpsc` channel types prevent accidental shared mutable aliasing across threads.

---

## Promises & Avoiding Deadlocks

A **Promise** is a tick upper bound sent by a zone to its outgoing neighbors, guaranteeing it will not send a train arriving before that tick. This conservative synchronization ensures zones stay ordered without starving or deadlocking.

- **Pre-computed neighbor topology**:
  - `incoming_neighbouring_zones()` determines the exact set of upstream zones a zone must wait on for promises.
  - `outgoing_zone_propagation()` (stored as `out_neighbours`) computes the minimum track distance (`min` over all tracks between the two zones) with a `propagation.max(1)` guard. Ensuring `propagation >= 1` guarantees promises strictly advance and prevents zero-distance deadlocks.

- **Promise announcement (`announce_promise()`)**:
  1. Promises are recomputed only when needed (e.g., `next_arrival.tick > self.active_promise || arrivals.is_empty()`).
  2. `earliest_future_tick` is determined by peeking at the min-heap `arrivals` (combined with `active_promise`).
  3. Redundant announcements are skipped using `last_earliest_future_tick` and `last_announced_promises`.
  4. The announced promise is computed as:
     ```rust
     promise = earliest_future_tick + propagation - 1
     ```
     *(Updated to `earliest_future_tick + propagation` in the [improved promise handling](#2-improved-promise-handling) fix.)*
  5. If `arrivals` is empty and `active_promise == Tick::MAX`, the zone announces `Tick::MAX` so downstream neighbors are free to proceed unrestricted.
  6. Incoming promises update `neighbour_promises` and `active_promise` inside `handle_message()`.
  7. When a zone cannot progress further after announcing promises, it calls `block_on_message()` (`receiver.recv()`), putting the thread to sleep until a new message arrives rather than busy-waiting.

---

## Termination

Initially, termination relied on `trains_in_flight` (counting trains currently on tracks or queued at stations):

- `trains_in_flight` is decremented whenever a zone processes a train arriving at its final destination.
- Once `trains_in_flight` reached `0`, the last zone in `process_arrival()` triggered `endgame()`, sending a termination message to all zones to exit their loops.
- Unused senders in `launch()` are dropped to prevent channels from staying open unexpectedly.

*(See [Termination — Global Barrier](#1-termination--global-barrier-option-1) below for the updated barrier-based termination design.)*

---

## Trace Output & Statistics

- **Trace Output**: Because each zone already produces a tick-sorted trace upon termination, `launch()` performs a k-way merge using a min-`BinaryHeap`—repeatedly popping the earliest trace entry across zones and pushing the next entry from that zone until all traces are merged into one globally sorted trace.
- **Statistics**: All zone thread handles are joined (`join()`), and their per-zone statistics are collected and combined into the final `Output`.

---

## Defense Feedback Fixes

Two issues identified during the project defense were addressed:

1. **Termination detection**
2. **Promise handling & busy-waiting**

### 1. Termination — Global Barrier (Option 1)

Instead of relying solely on `trains_in_flight` and `Message::Terminate` messages, we implemented **Option 1 (Global Barrier)** using a shared `Arc<TermBarrier>` across all zones.

- **Checkpoint interval**:
  ```rust
  pub(crate) const CHECKPOINT_INTERVAL: Tick = 1000;
  ```
  Every `1000` ticks, all zones synchronize at a checkpoint. Once all zones reach the checkpoint **and** `trains_in_flight == 0`, the simulation terminates cleanly.

- **Barrier internals**:
  - `Mutex<BarrierState>`: Shared state containing the count of zones that have reached the current checkpoint (`zones_check`), the current checkpoint round (`bell`), and the `termination` boolean flag. (This mutex is used solely for the barrier state, not for synchronizing zone simulation data.)
  - `waker: Condvar`: Puts waiting zones to sleep without busy-waiting and notifies all waiting zones once the final zone arrives at the checkpoint.
  - `trains_in_flight` is only decremented inside `process_arrival()` when a train reaches its final destination, so no trains can be missed while zones are synchronized at a barrier.
  - `Message::Terminate` was removed since termination is now decided directly by the shared barrier.

- **Simulation loop (`sim.rs` / `simulate()`)**:
  Each zone bounds event processing by:
  ```rust
  let bound = self.active_promise.min(self.next_checkpoint);
  ```
  A zone processes events only if both its `active_promise` and `next_checkpoint` allow it. If `active_promise` is not yet high enough to reach the checkpoint, it announces promises and waits for incoming messages; otherwise, it enters the termination barrier:

  ```rust
  if self.active_promise < self.next_checkpoint {
      // Wait until we receive a promise allowing us to reach the checkpoint
      self.announce_promise();
      if self.block_on_message() {
          break 'thread_simulation;
      }
      continue 'thread_simulation;
  }

  self.announce_promise(); // Reached checkpoint bound; synchronize with all zones

  if self.barrier.checkpoint(&self.trains_in_flight) {
      break 'thread_simulation;
  }
  self.next_checkpoint = self.next_checkpoint.saturating_add(CHECKPOINT_INTERVAL);
  ```

### 2. Improved Promise Handling

- **Sleep instead of busy-wait**: When a zone cannot make progress while waiting for a promise, `block_on_message()` blocks on `receiver.recv()`, sleeping until a message arrives rather than repeatedly polling the channel.
- **Updated promise formula**: Changed from `promise = tick + propagation - 1` to:
  ```rust
  promise = tick + propagation
  ```
- **Consistent announcements**: Ensured `announce_promise()` is called after processing an event within the `active_promise` bound as well as when waiting for further progress.
