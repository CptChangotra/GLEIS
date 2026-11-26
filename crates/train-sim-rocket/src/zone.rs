use std::collections::{BinaryHeap, HashMap};
use std::sync::atomic::AtomicUsize;
use std::sync::mpsc::{Receiver, Sender};
use std::sync::Arc;

use train_sim_core::{
    output::{Output, StatisticsEntry, TraceEntry},
    scenario::{Scenario, Tick, ZoneId},
    simulation::{StationId, Train},
    validator::Validator,
};

use crate::event::{Message, TrainArrival, NO_STATION};
use crate::network::{RailwayNetwork, TrackState};

#[allow(dead_code)]
pub(crate) struct Statistics {
    pub(crate) tick: Tick,
    pub(crate) train_count: usize,
    pub(crate) log: Vec<StatisticsEntry>,
}

impl Statistics {
    pub(crate) fn push_entry(&mut self) {
        let last = self.log.last();
        if last.is_none_or(|entry| self.train_count != entry.traveling) {
            self.log.push(StatisticsEntry {
                tick: self.tick,
                traveling: self.train_count,
            });
        }
    }
}

pub(crate) struct Zone {
    pub(crate) zone_id: usize,
    pub(crate) scenario: Scenario,
    pub(crate) trains: Vec<Train>,
    pub(crate) trace: Vec<TraceEntry>,
    pub(crate) zone_to_statistics: Vec<Option<Statistics>>,
    pub(crate) network: Arc<RailwayNetwork>,
    pub(crate) track_states: Vec<Vec<TrackState>>,
    pub(crate) graph: Vec<Vec<(StationId, u64)>>,
    /// pseuco <? for each zone
    pub(crate) receiver: Receiver<Message>,
    /// pseuco <! channels indexed by their zone_id
    /// * [`None`] the zone itself
    /// * [`Some`] other zones
    pub(crate) senders: Vec<Option<Sender<Message>>>,
    /// Keep track of promises received per Zone
    pub(crate) neighbour_promises: HashMap<ZoneId, Tick>,
    /// Maps every outgoing zone from this zone to the shortest distance between them.
    pub(crate) out_neighbours: Vec<(ZoneId, Tick)>,
    /// Maps every outgoing neighbour to its last announced promise. Used to updating and announing promises.
    pub(crate) last_announced_promises: Vec<Tick>,
    /// MinHeap Arrivals to process nearest arrivals
    pub(crate) arrivals: BinaryHeap<TrainArrival>,
    /// Train`s that haven't reached destination, i.e, running on tracks or queued at some station.
    pub(crate) trains_in_flight: Arc<AtomicUsize>,
    /// The bell rang ONLY once by a Zone to trigger Termination through Termination Manager.
    pub(crate) termination_bell: Sender<()>,
    /// The upper bound of ticks a zone is allowed to process through.
    pub(crate) active_promise: Tick,
    /// CP Forum said all TrainArrivals must be sent to validator.
    pub(crate) validator: Arc<dyn Validator>,
    ///value from the last time announce_promise actually did its work each neighbor
    pub(crate) last_earliest_future_tick: Option<Tick>,
    ///Termination Ticket
    pub(crate) active_tticket: Tick,
    // is_terminated ? do not send promises : send promises.
    pub(crate) is_terminated: bool,
    /// Bumped every time a fresh TTicket arrives (regardless of its value).
    /// Used to rate-limit promise announcements: two zones whose only
    /// mutual promise dependency is on each other (no real arrival ever
    /// anchors either of them) will otherwise inflate their announced
    /// promises off of each other's echo, forever, at whatever rate the
    /// mpsc channels + scheduler allow -- a busy loop dressed up as
    /// message passing. See [`Zone::announce_promise`].
    pub(crate) ticket_generation: u64,
    /// The `ticket_generation` at which we last actually announced a
    /// rate-limited (pure-echo, see `announce_promise`) promise.
    pub(crate) announced_generation: Option<u64>,
    /// Whether we've processed a real arrival since the last time we
    /// announced promises. Distinguishes "this announcement reflects real
    /// progress" (never throttled) from "this announcement is purely an
    /// echo of a neighbour's promise, with nothing real behind it" (subject
    /// to rate-limiting). See [`Zone::announce_promise`].
    pub(crate) real_progress_since_last_announce: bool,
}

impl Zone {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        zone_id: usize,
        scenario: Scenario,
        network: Arc<RailwayNetwork>,
        receiver: Receiver<Message>,
        senders: Vec<Option<Sender<Message>>>,
        trains_in_flight: Arc<AtomicUsize>,
        termination_bell: Sender<()>,
        validator: Arc<dyn Validator>,
    ) -> Self {
        let track_states: Vec<Vec<TrackState>> = network.track_states_template.clone();
        let graph: Vec<Vec<(StationId, u64)>> = network.graph_template.clone();

        let zone_to_statistics = Vec::from_iter(scenario.zones.iter().enumerate().map(|(zone, zone_meta)| {
            if zone == zone_id && scenario.queries.contains(&*zone_meta.name) {
                Some(Statistics {
                    tick: 0,
                    train_count: 0,
                    log: Vec::new(),
                })
            } else {
                None
            }
        }));

        let train_count = scenario.services.iter().map(|t| t.departures.len()).sum();
        let mut trains = Vec::with_capacity(train_count);
        for service in &scenario.services {
            let origin = network.station_name_to_id[&service.origin];
            let destination = network.station_name_to_id[&service.destination];
            trains.extend(service.departures.iter().map(|&departure| {
                Train {
                    name: service.name.clone(),
                    start_on: departure,
                    origin,
                    destination,
                }
            }));
        }

        let mut arrivals = BinaryHeap::new();
        for (train_id, train) in trains.iter().enumerate() {
            let origin_zone = network.station_to_zone[train.origin];
            if origin_zone == zone_id {
                arrivals.push(TrainArrival {
                    tick: train.start_on,
                    train: train_id,
                    station: train.origin,
                    prev_station: NO_STATION,
                });
            }
        }

        let out_neighbours = network.outgoing_zone_propagation(zone_id, &scenario);
        let last_announced_promises = vec![0; out_neighbours.len()];
        let neighbour_promises: HashMap<ZoneId, Tick> =
            HashMap::from_iter(network.incoming_neighbouring_zones(zone_id, &scenario).into_iter().map(|z| (z, 0)));
        // Tick::MAX allows us to proceed as long as the zone could, as there is no promise holding back the zone.
        let active_promise = neighbour_promises.values().copied().min().unwrap_or(Tick::MAX);

        let active_tticket = 0;

        Self {
            zone_id,
            scenario,
            trains,
            trace: vec![],
            zone_to_statistics,
            network,
            track_states,
            graph,
            receiver,
            senders,
            neighbour_promises,
            out_neighbours,
            last_announced_promises,
            arrivals,
            trains_in_flight,
            termination_bell,
            active_promise,
            validator,
            last_earliest_future_tick: None,
            active_tticket,
            is_terminated: false,
            ticket_generation: 0,
            announced_generation: None,
            real_progress_since_last_announce: true,
        }
    }

    pub(crate) fn into_output(mut self) -> Output {
        self.trace.sort_by_key(|x| x.tick);

        let statistics =
            HashMap::from_iter(self.zone_to_statistics.into_iter().enumerate().filter_map(
                |(zone, stats)| {
                    let mut stats = stats?;
                    stats.push_entry();
                    Some(((*self.scenario.zones[zone].name).clone(), stats.log))
                },
            ));

        Output {
            scenario: self.scenario,
            trace: self.trace,
            statistics,
        }
    }
}
