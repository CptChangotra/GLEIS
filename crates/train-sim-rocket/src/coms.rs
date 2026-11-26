use std::cmp::Reverse;

use train_sim_core::scenario::{Tick, ZoneId};

use crate::event::Message;
use crate::zone::Zone;

impl Zone {
    /// Announces the promises to the respective neighbour.
    /// Sends individual `promise = tick + propagation` to the respective zone.
    ///
    /// A zone with no real local work of its own right now (`next_event_tick
    /// == Tick::MAX`) has nothing anchoring its `active_promise` to reality
    /// -- it's purely a function of what its neighbours last told it. If two
    /// such zones are each other's only promise-neighbour (no real train
    /// ever passes through either), each side's promise is just the other's
    /// echo plus `propagation`: they'd keep re-announcing larger and larger
    /// promises to each other as fast as the channels/scheduler allow,
    /// forever, regardless of tickets or of the real final arrival elsewhere
    /// in the system. So idle zones are rate-limited to at most one
    /// re-announcement per ticket generation (see
    /// `ticket_generation`/`announced_generation`), tying any echo-driven
    /// churn to the same wall-clock cadence as ticket escalation, which
    /// blocks properly instead of spinning. Zones with real pending work are
    /// never throttled: their progress is naturally bounded by finitely many
    /// real events, so eager announcing there is both safe and necessary
    /// for legitimate cross-zone propagation to stay fast.
    pub(crate) fn announce_promise(&mut self) {
        if self.is_terminated { return; }
        if self.out_neighbours.is_empty() { return; }

        let next_event_tick = self.arrivals.peek().map_or(Tick::MAX, |a| a.tick);
        let earliest_future_tick = next_event_tick.min(self.active_promise);

        if self.last_earliest_future_tick == Some(earliest_future_tick) { //Skip if unnecessary
            return;
        }
        let is_idle = next_event_tick == Tick::MAX;
        if is_idle && self.announced_generation == Some(self.ticket_generation) { //Skip if already spent this generation's budget
            return;
        }
        self.last_earliest_future_tick = Some(earliest_future_tick);
        if is_idle {
            self.announced_generation = Some(self.ticket_generation);
        }

        for index in 0..self.out_neighbours.len() {
            let (neighbour, propagation) = self.out_neighbours[index];
            let promise = if earliest_future_tick == Tick::MAX {
                Tick::MAX
            } else {
                earliest_future_tick
                    .saturating_add(propagation)
            };

            if promise >= self.last_announced_promises[index].saturating_add(propagation) {
                self.last_announced_promises[index] = promise;
                self.send_to(
                    neighbour,
                    Message::Promise {
                        from_zone: self.zone_id,
                        tick: Reverse(promise),
                    },
                );
            }
        }
    }

    /// Handles an incoming message received in the receive <? channel.
    /// * `Message::Train` => push the TrainArrivals to arrival to later process it.
    /// * `Message::Promise` => acknowledge the promise and update active_promise.
    /// * `Message::TTicket` => Receive a Termination Ticket Tick upto which you are allowed to simulate.
    /// * `Message::Terminate` => terminate the thread.
    pub(crate) fn handle_message(&mut self, msg: Message) -> bool {
        match msg {
            Message::Train(arrival) => {
                self.arrivals.push(arrival);
                false
            },
            Message::Promise { from_zone, tick } => {
                let Reverse(tick) = tick;
                let entry = self.neighbour_promises.entry(from_zone).or_insert(0);
                // Update the hashMap entry to the specific zone.
                *entry = (*entry).max(tick);
                // Update active_promise.
                self.active_promise = self
                    .neighbour_promises
                    .values()
                    .copied()
                    .min()
                    .unwrap_or(Tick::MAX);
                false
            },
            Message::TTicket(tick) => {
                self.active_tticket = self.active_tticket.max(tick);
                // Bump regardless of whether the value actually grew: the
                // manager resends every CHECK_INTERVAL even once tickets
                // saturate, and it's this steady cadence (not the ticket's
                // magnitude) that paces announce_promise's rate limit.
                self.ticket_generation += 1;
                false
            }
            Message::Terminate => {
                self.is_terminated = true;
                true
            },
        }
    }

    /// Zone idling, so it must wait for a message while being blocked.
    pub(crate) fn block_on_message(&mut self) -> bool {
        match self.receiver.recv() {
            Ok(msg) => self.handle_message(msg),
            Err(_) => true,
        }
    }

    /// Send a message to a single zone.
    pub(crate) fn send_to(&self, zone: ZoneId, msg: Message) {
        if let Some(sender) = &self.senders[zone] {
            let _ = sender.send(msg);
        }
    }
}
