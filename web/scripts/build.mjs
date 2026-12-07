import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { networks } from '../networks.mjs';
import { buildReplay } from '../replay.mjs';
import { buildTimetableReplay } from '../timetable.mjs';

const web = new URL('../', import.meta.url);
const dist = new URL('dist/', web);
const readJSON = async path => JSON.parse(await readFile(path, 'utf8'));
const mapFiles = new Set(Object.values(networks).map(network => network.map).filter(Boolean));
const maps = new Map(await Promise.all([...mapFiles].map(async file =>
  [file, await readJSON(new URL('assets/' + file, web))])));

await Promise.all(['assets/', 'data/'].map(path => rm(new URL(path, dist), { recursive: true, force: true })));
await mkdir(new URL('data/', dist), { recursive: true });
await Promise.all([
  ...['index.html', 'styles.css', 'app.mjs', 'map.mjs', 'networks.mjs', 'replay.mjs', 'timetable.mjs', 'assets'].map(
    path => cp(new URL(path, web), new URL(path, dist), { recursive: true }),
  ),
  ...Object.entries(networks).map(async ([key, network]) => {
    const { filename } = network;
    const sourceDirectory = network.clock ? 'data/' : '../scenarios/public/';
    const source = await readFile(new URL(sourceDirectory + filename, web));
    const output = JSON.parse(source);
    const geography = network.map && { ...maps.get(network.map), ...maps.get('world-map.json') };
    const replay = network.clock ? buildTimetableReplay(output, geography, network) : buildReplay(output, geography);
    await writeFile(new URL('data/' + filename, dist), source);
    console.log(key + ': verified ' + replay.journeys.length + ' journeys');
  }),
]);
