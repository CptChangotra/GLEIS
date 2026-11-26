use std::cmp::Ordering;
use core::cmp::Reverse;

use train_sim_core::{
    scenario::Tick,
    simulation::{StationId, TrainId},
};

/// Main event of the simulation.
#[derive(Debug, Copy, Clone, Eq, PartialEq)]
pub struct TrainArrival {
    /// Tick in which the train will arrive.
    pub tick: Tick,
    /// ID of the train that is moving.
    pub train: TrainId,
    /// ID of the station on which the train arrives.
    pub station: StationId,
    /// ID of the train's previous station. May be [`NO_STATION`] if `station`
    /// is the first on the train's journey.
    pub prev_station: StationId,
}
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
/// The content passed in the `mpsc` channels
/// * `Train(TrainArrival)` to transfer the ownership of a train from one zone to another.
/// * `Promise { from_zone, tick }` to send a promise from one zone to a specific zone.
/// * `TTicket(Tick)` a termination ticket from Termination Manager, the sets the bounds upto which a Zone may simulate.
/// * `Terminate` signalled by the Termination Manager that officially orders a Zone to terminate.
pub enum Message {
    Train(TrainArrival),
    Promise { from_zone: usize, tick: Reverse<Tick> },
    TTicket(Tick),
    Terminate,
}

pub const NO_STATION: StationId = StationId::MAX;

// Necessary traits for the priority queue. Note that the order is reversed
// here, because `BinaryHeap`, the priority queue implementation we use, is a
// max-priority queue while we want events with the lowest tick number (and then
// the lowest train ID) to be processed first.
impl Ord for TrainArrival {
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .tick
            .cmp(&self.tick)
            .then_with(|| other.train.cmp(&self.train))
    }
}

impl PartialOrd for TrainArrival {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
