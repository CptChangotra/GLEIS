import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { networks } from '../networks.mjs';
import { buildReplay } from '../replay.mjs';
import { buildTimetableReplay } from '../timetable.mjs';

const web = new URL('../', import.meta.url);
const dist = new URL('dist/', web);
const readJSON = async path => JSON.parse(await readFile(path, 'utf8'));
const maps = new Map(Object.values(networks).filter(network => network.map)
  .map(network => [network.map, new URL('assets/' + network.map, web)]));
for (const [file, url] of maps) maps.set(file, await readJSON(url));

await rm(new URL('data/', dist), { recursive: true, force: true });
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
    const geography = maps.get(network.map);
    const replay = network.clock ? buildTimetableReplay(output, geography, network) : buildReplay(output, geography);
    await writeFile(new URL('data/' + filename, dist), source);
    console.log(key + ': verified ' + replay.journeys.length + ' journeys');
  }),
]);
