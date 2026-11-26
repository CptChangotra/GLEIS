use core::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use train_sim_core::{
    output::{Output, TraceEntry},
    scenario::{Scenario, Tick},
    validator::Validator,
};

mod coms;
mod event;
mod network;
mod sim;
mod zone;

use crate::event::Message;
use crate::network::RailwayNetwork;
use crate::zone::Zone;

pub fn launch(scenario: Scenario, validator: Arc<dyn Validator>, starship: bool) -> Output {
    if starship {
        panic!("Starship has not been implemented.")
    } else {
        let trains_in_flight: usize = scenario.services.iter().map(|s| s.departures.len()).sum();
        let trains_in_flight = Arc::new(AtomicUsize::new(trains_in_flight));
        let network_central = Arc::new(RailwayNetwork::new(&scenario));
        let mut senders = vec![];
        let mut receivers = vec![];
        let zones_n = scenario.zones.len();
        for _ in 0..zones_n {
            let (tx, rx) = channel();
            senders.push(tx);
            receivers.push(rx);
        }
        
        // Copy of senders to be managed by Termination Manager.
        let manager_senders = senders.clone();

        // Termination channel.
        // case x <? bell_rx: { I must terminate. }
        // case bell_rx <! () => Its Termination Time!
        let (bell_tx, bell_rx) = channel::<()>();

        let zone_handles: Vec<JoinHandle<Output>> = (0..zones_n).map(|x| {
            let zone_id = x;
            let scenario = scenario.clone();
            let network = Arc::clone(&network_central);
            let trains_in_flight = Arc::clone(&trains_in_flight);
            let termination_bell = bell_tx.clone();
            let receiver = receivers.remove(0);
            let senders = Vec::from_iter(
                senders
                    .iter()
                    .enumerate()
                    .map(|(id, tx)| (id != zone_id).then(|| tx.clone())),
            );
            let validator = Arc::clone(&validator);

            thread::spawn(move || {
                let mut zone = Zone::new(zone_id, scenario, network, receiver, senders, trains_in_flight, termination_bell, validator);
                zone.simulate();
                zone.into_output()
            })
        }).collect();

        drop(senders);
        drop(bell_tx);

        // Termination Manager takes over and oversees the Simulation.
        // It is responssible to signal termination at the right time.
        // A standalone thread on its own.
        let termination_manager = thread::spawn(move || {
            // This number is random, I just needed something smaller than Tick::MAX
            const INITIAL_TICKET: Tick = 1 << 16;
            // My highest level of patience to wait for bell, otherwise I take action.
            const CHECK_INTERVAL: Duration = Duration::from_millis(25);

            let mut ticket: Tick = INITIAL_TICKET;
            loop {
                for sender in &manager_senders {
                    let _ = sender.send(Message::TTicket(ticket));
                }

                if trains_in_flight.load(Ordering::SeqCst) == 0 {
                    break;
                }

                match bell_rx.recv_timeout(CHECK_INTERVAL) {
                    // Bell rang already, end.
                    Ok(()) => break,
                    // Waited long enough for bell, gotta give a bigger TTicker @ line 99
                    Err(RecvTimeoutError::Timeout) => {}
                    // Bell has been dropped?! Okay so, we terminated already haha.
                    Err(RecvTimeoutError::Disconnected) => break,
                }

                ticket = ticket.saturating_mul(2);
            }
            // Then order Termination, yay!
            // Sehr geehrte Fahrgäste, bitte hauen Sie nun ab xD
            for sender in &manager_senders {
                let _ = sender.send(Message::Terminate);
            }
        });

        let mut all_stats =  HashMap::new();
        let mut traces_per_zone: Vec<VecDeque<TraceEntry>> = Vec::with_capacity(zone_handles.len());

        for handle in zone_handles {
            let output = handle.join().unwrap();
            traces_per_zone.push(output.trace.into()); //into() turns Vec into VecDeque!!!!

            for (zone_name, stats) in output.statistics {
                all_stats.insert(zone_name, stats);
            }
        }

        // Official End of Simulation.
        termination_manager.join().unwrap();

        //Repeatedly grab the smallest from list
        //first entry from each of the lists (that are alrdy sorted) so we put that into heap :D
        let mut firsts: BinaryHeap<Reverse<(Tick, usize)>> = BinaryHeap::new(); //firsts: earliest stuff per zone
        for (zone_pos, zone_trace) in traces_per_zone.iter().enumerate() {
            if let Some(front) = zone_trace.front() {
                firsts.push(Reverse((front.tick, zone_pos)));
            }
        }

        let total_len: usize = traces_per_zone.iter().map(VecDeque::len).sum();
        let mut all_traces = Vec::with_capacity(total_len);

        while let Some(Reverse((_, zone_pos))) = firsts.pop() {
            let entry = traces_per_zone[zone_pos].pop_front().unwrap();
            all_traces.push(entry);

            // zone_list moved once to front, check elemnt at index 0 and put
            // it back into the heap so it comes again for next time
            if let Some(next) = traces_per_zone[zone_pos].front() {
                firsts.push(Reverse((next.tick, zone_pos)));
            }
        }


        Output {
            scenario,
            trace: all_traces,
            statistics: all_stats,
        }
    }
}
