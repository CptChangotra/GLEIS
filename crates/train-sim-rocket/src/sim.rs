use std::sync::atomic::Ordering;

use train_sim_core::{output::TraceEntry, scenario::Tick, simulation::next_track};

use crate::event::{Message, TrainArrival, NO_STATION};
use crate::zone::Zone;

impl Zone {
    /// Trigger for each zone thread.
    /// This is where the message passing and termination mechanisms work.
    /// Annouces promsises after processing an event within active_promise bound or otherwise.
    pub(crate) fn simulate(&mut self) {
        'thread_simulation: loop {
            while let Ok(msg) = self.receiver.try_recv() {
                if self.handle_message(msg) { break 'thread_simulation; }
            }

            if let Some(next_arrival) = self.arrivals.peek() {
                // Promise := till what to PROCESS events.
                // TTicket := till what to SIMULATE.
                if next_arrival.tick <= self.active_promise.min(self.active_tticket) {
                    let arrival = self.arrivals.pop().unwrap();
                    self.validator.process(arrival.tick, self.zone_id, arrival.train);
                    self.process_arrival(arrival); //Zone shouldnt decide on termination anymore
                    self.announce_promise();
                    continue;
                }
            }
            self.announce_promise();
            if self.block_on_message() { break 'thread_simulation; }
        }
    }

    /// Processes a train arrival at a designated station.
    /// Updates stats, builds trace and helps in termination detection using trains_in_flight
    /// * [`arrival`]: the train arrival popped from the minHeap self.arrivals
    /// update counter for trains_in_flight, but doesnt decide for termanting fully anymore
    fn process_arrival(&mut self, arrival: TrainArrival) {
        // We just did real work: the very next announce_promise() reflects
        // genuine progress, not an echo of a neighbour's promise, so it
        // must never be rate-limited (see announce_promise's docs).
        self.real_progress_since_last_announce = true;

        let now = arrival.tick;
        let current_station = arrival.station;
        let prev_station = arrival.prev_station;
        let current_zone = self.network.station_to_zone[current_station];

        let was_moving_within_zone = prev_station != NO_STATION
            && self
                .network
                .stations_in_same_zone(current_station, prev_station);

        let train_id = arrival.train;
        let train = &self.trains[train_id];

        let mut train_count_delta = 0;
        let mut trace_destination = None;

        let reached_destination = train.destination == current_station;
        if reached_destination {
            if was_moving_within_zone {
                train_count_delta = -1;
            }
        } else {
            let zone_stations = &self.network.zone_to_stations[current_zone];
            let penalized_zone_connections = Vec::from_iter(zone_stations.iter().map(|&station| {
                std::mem::replace(
                    &mut self.graph[station],
                    Vec::from_iter(self.track_states[station].iter().map(|t| {
                        let costs = t.distance + t.occupied_until.saturating_sub(now);
                        (t.destination, costs)
                    })),
                )
            }));

            let track = next_track(current_station, train.destination, &self.graph);

            for (&station, connections) in zone_stations.iter().zip(penalized_zone_connections) {
                self.graph[station] = connections;
            }

            let track_state = &mut self.track_states[current_station][track];
            let arrival_tick = Tick::max(now, track_state.occupied_until) + track_state.distance;
            track_state.occupied_until = arrival_tick;
            let next_station = track_state.destination;


            let will_stay_in_zone = self
                .network
                .stations_in_same_zone(current_station, next_station);

            if will_stay_in_zone {
                self.arrivals.push(TrainArrival {
                        tick: arrival_tick,
                        train: train_id,
                        station: next_station,
                        prev_station: current_station,
                    });
            } else {
                let zone_to_go = self.network.station_to_zone[next_station];
                self.send_to(
                    zone_to_go,
                    Message::Train(TrainArrival {
                        tick: arrival_tick,
                        train: train_id,
                        station: next_station,
                        prev_station: current_station,
                    }),
                );
            }

            if was_moving_within_zone {
                if !will_stay_in_zone {
                    train_count_delta = -1;
                }
            } else {
                if will_stay_in_zone {
                    train_count_delta = 1;
                }
            }

            if self.scenario.trace {
                trace_destination = Some(self.network.station_id_to_name[next_station].clone());
            }
        }

        if self.scenario.trace {
            self.trace.push(TraceEntry {
                tick: now,
                train: train.name.clone(),
                origin: self.network.station_id_to_name[current_station].clone(),
                destination: trace_destination,
            });
        }
        if let Some(stats) = &mut self.zone_to_statistics[current_zone] {
            if stats.tick != now {
                stats.push_entry();
                stats.tick = now;
            }
            stats.train_count = stats.train_count.wrapping_add_signed(train_count_delta);
        }

        if reached_destination {
            if self.trains_in_flight.fetch_sub(1, Ordering::SeqCst) == 1 {
                let _ = self.termination_bell.send(());
            }
        }
    }
}
