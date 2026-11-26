use std::{collections::HashMap, collections::HashSet, sync::Arc};

use train_sim_core::{
    scenario::{Scenario, Tick, ZoneId},
    simulation::StationId,
};

//Static per-track info, which is the same for every zone thread.
//occupied_until is always 0 (-> template for each zone)
//clones into its own mutable copy when started
#[derive(Clone, Copy, Debug)]
pub struct TrackState {
    pub destination: StationId,
    pub distance: u64,
    pub occupied_until: Tick,
}

pub struct RailwayNetwork {
    pub zone_to_stations: Vec<Vec<StationId>>,
    pub station_to_zone: Vec<ZoneId>,
    pub station_name_to_id: HashMap<Arc<String>, StationId>,
    pub station_id_to_name: Vec<Arc<String>>,
    //Computed once so cloned by every zone instead of completely being built again
    pub track_states_template: Vec<Vec<TrackState>>,
    pub graph_template: Vec<Vec<(StationId, u64)>>,
}

impl RailwayNetwork {
    pub fn new(scenario: &Scenario) -> Self {
        let station_count: usize = scenario.zones.iter().map(|zone| zone.locations.len()).sum();
        let mut station_name_to_id = HashMap::with_capacity(station_count);
        let mut station_id_to_name = Vec::with_capacity(station_count);
        let mut station_to_zone = Vec::with_capacity(station_count);
        let zone_to_stations: Vec<Vec<StationId>> =
            Vec::from_iter(scenario.zones.iter().enumerate().map(|(zone_id, zone)| {
                Vec::from_iter(zone.locations.iter().map(|location| {
                    let station_id = station_to_zone.len();
                    station_name_to_id.insert(location.name.clone(), station_id);
                    station_id_to_name.push(location.name.clone());
                    station_to_zone.push(zone_id);
                    station_id
                }))
            }));

        // This loop used to run once PER ZONE THREAD in Zone::new (Change: runs once here now)
        let mut track_states_template: Vec<Vec<TrackState>> = vec![vec![]; station_count];
        for (origin_name, track_segments) in scenario.connections.iter() {
            let origin = station_name_to_id[origin_name];
            track_states_template[origin] = track_segments
                .iter()
                .map(|t| TrackState {
                    destination: station_name_to_id[&t.destination],
                    distance: t.distance,
                    occupied_until: 0,
                })
                .collect();
        }

        let graph_template: Vec<Vec<(StationId, u64)>> = track_states_template
            .iter()
            .map(|ts| {
                Vec::from_iter(ts.iter().map(|t| {
                    let penalized = t.distance as f64 * scenario.parameters.international_penalty;
                    (t.destination, penalized as u64)
                }))
            })
            .collect();

        Self {
            zone_to_stations,
            station_name_to_id,
            station_to_zone,
            station_id_to_name,
            track_states_template,
            graph_template,
        }
    }

    pub fn stations_in_same_zone(&self, st_a: StationId, st_b: StationId) -> bool {
        self.station_to_zone[st_a] == self.station_to_zone[st_b]
    }

    #[allow(dead_code)]
    pub fn station_count(&self) -> usize {
        self.station_to_zone.len()
    }

    pub fn outgoing_zone_propagation(
        &self,
        zone: ZoneId,
        scenario: &Scenario,
    ) -> Vec<(ZoneId, Tick)> {
        let mut propagations: HashMap<ZoneId, Tick> = HashMap::new();

        for &station in &self.zone_to_stations[zone] {
            let station_name = self.station_id_to_name[station].as_str();

            let Some(out_tracks) = scenario.connections.get(station_name) else {
                continue;
            };

            for track in out_tracks {
                let id = self.station_name_to_id[&track.destination];
                let destination_zone = self.station_to_zone[id];

                if destination_zone != zone {
                    let propagation = track.distance.max(1);
                    propagations
                        .entry(destination_zone)
                        .and_modify(|shortest| *shortest = (*shortest).min(propagation))
                        .or_insert(propagation);
                }
            }
        }

        propagations.into_iter().collect()
    }

    pub fn incoming_neighbouring_zones(&self, zone: ZoneId, scenario: &Scenario) -> Vec<ZoneId> {
        let mut neighbours = HashSet::new();

        for (origin_name, out_tracks) in scenario.connections.iter() {
            let origin_id = self.station_name_to_id[origin_name];
            let origin_zone = self.station_to_zone[origin_id];
            if origin_zone == zone {
                continue;
            }

            for track in out_tracks {
                let dest_id = self.station_name_to_id[&track.destination];
                if self.station_to_zone[dest_id] == zone {
                    neighbours.insert(origin_zone);
                    break;
                }
            }
        }

        neighbours.into_iter().collect()
    }
}