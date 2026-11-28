'use strict';
// Shared by the browser and parser tests.
(() => {
  const scalar = value => value == null || /^(?:--|N\/A|NONE|NULL)$/i.test(String(value).trim()) ? '' : String(value).trim();
  const metric = (value, power = false) => {
    const raw = scalar(value), n = Number(raw);
    return !raw || !Number.isFinite(n) || Math.abs(n) > 9000 || (power && n === 0) ? null : n;
  };
  const lteBand = value => {
    const raw = scalar(value);
    if (!raw || raw === '0') return '';
    // `wan_active_band` is shared by LTE and NR. In SA the firmware can put
    // `n78` there while every LTE serving-cell field is empty; never turn an
    // explicitly NR-prefixed value into a fabricated LTE `B78` carrier.
    if (/^n\d+$/i.test(raw)) return '';
    const match = raw.match(/^B?(\d+)$/i);
    return match ? `B${Number(match[1])}` : raw;
  };
  const positive = value => scalar(value) !== '0' ? scalar(value) : '';
  const integer = (value, min, max) => {
    const raw = scalar(value), number = Number(raw);
    return /^\d+$/.test(raw) && number >= min && number <= max ? String(number) : '';
  };
  const nrBand = value => {
    const number = integer(scalar(value).replace(/^(?:nr\s+band\s+|n)/i, ''), 1, 263);
    return number ? `n${number}` : '';
  };
  // U60 NR channels are above 400; a band number in a truncated row is not a channel.
  const nrChannel = value => integer(value, 401, 3279165);
  const nrWidth = value => integer(scalar(value).replace(/\s*MHz$/i, ''), 1, 400);
  const readMeasurements = ([rsrp, rsrq, sinr, rssi]) => ({
    rsrp: metric(rsrp, true), rsrq: metric(rsrq), sinr: metric(sinr), rssi: metric(rssi, true)
  });
  function nrCarrier(parts) {
    // Compact rows share the LTE layout. Extended NR rows are
    // flag,PCI,state,band,ARFCN,BW,flag,RSRP,RSRQ,SINR,RSSI.
    const extended = parts.length >= 6 && nrChannel(parts[4]) !== '';
    const pci = integer(parts[extended ? 1 : 0], 0, 1007);
    const band = nrBand(parts[extended ? 3 : 1]);
    const channel = nrChannel(parts[extended ? 4 : 3]);
    if (!pci || !band || !channel) return null;

    let embeddedMeasurements;
    if (extended && parts.length >= 8) {
      embeddedMeasurements = readMeasurements(parts.slice(7));
      const {rsrp, rsrq, sinr, rssi} = embeddedMeasurements;
      // Configured NR carriers can report this floor tuple before they are measured.
      if (rsrp === -140 && rsrq === -43 && sinr === -23 && rssi === -120) {
        embeddedMeasurements = readMeasurements([]);
      }
    }
    return {pci, band, channel, bandwidth: nrWidth(parts[extended ? 5 : 4]), embeddedMeasurements};
  }
  function radio(data, rat) {
    const nr = rat === 'nr', prefix = nr ? 'nr5g' : 'lte';
    const primary = {
      role: 'PCC', band: nr ? nrBand(data.nr5g_action_band) : lteBand(data.wan_active_band),
      pci: nr ? integer(data.nr5g_pci, 0, 1007) : scalar(data.lte_pci),
      channel: nr ? nrChannel(data.nr5g_action_channel) : positive(data.wan_active_channel),
      bandwidth: nr ? nrWidth(data.nr5g_bandwidth) : '', cellId: positive(nr ? data.nr5g_cell_id : data.cell_id),
      rsrp: metric(data[`${prefix}_rsrp`], true), rsrq: metric(data[`${prefix}_rsrq`]),
      sinr: metric(data[`${prefix}_snr`]), rssi: metric(data[`${prefix}_rssi`], true)
    };
    const rows = scalar(data[nr ? 'nrca' : 'lteca']).split(';').filter(row => row.trim()).map(row => {
      const parts = row.split(',').map(part => part.trim());
      if (nr) return parts.length < 5 ? null : nrCarrier(parts);
      if (parts.length < 5 || !positive(parts[1]) || !positive(parts[3])) return null;
      return {pci: scalar(parts[0]), band: lteBand(parts[1]), channel: positive(parts[3]), bandwidth: positive(parts[4])};
    });
    const signals = scalar(data[nr ? 'nrcasig' : 'ltecasig']).split(';').filter(row => row.trim()).map(row => {
      const parts = row.split(',');
      return parts.length < 4 ? null : readMeasurements(parts);
    });
    // PCI is reused between cells: match the primary using PCI AND channel.
    const pccIndex = rows.findIndex(row => row && primary.pci && primary.channel && row.pci === primary.pci && row.channel === primary.channel);
    if (pccIndex >= 0) {
      primary.bandwidth = rows[pccIndex].bandwidth || primary.bandwidth;
      primary.band = primary.band || rows[pccIndex].band;
    }
    const carriers = [];
    if (primary.band || primary.channel || primary.cellId || primary.rsrp !== null) carriers.push(primary);
    const seen = new Set(carriers.map(carrier => `${carrier.pci}|${carrier.channel}|${carrier.band}`));
    let signalIndex = 0;
    for (const [index, row] of rows.entries()) {
      if (index === pccIndex) continue;
      const positionalMeasurements = signals[signalIndex++];
      if (!row) continue;
      const key = `${row.pci}|${row.channel}|${row.band}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const {embeddedMeasurements, ...carrier} = row;
      carriers.push({role: `SCC ${carriers.filter(carrier => carrier.role !== 'PCC').length + 1}`, ...carrier,
        cellId: '', rsrp: null, rsrq: null, sinr: null, rssi: null, ...(embeddedMeasurements ?? positionalMeasurements)});
    }
    return {carriers, measured: carriers.some(carrier => carrier.rsrp !== null), caInactive: !nr && scalar(data.lteca_state) === '0'};
  }
  function parse(data = {}) {
    const lte = radio(data, 'lte'), nr = radio(data, 'nr');
    const raw = scalar(data.network_type), normalized = raw.toUpperCase().replace(/[\s_-]/g, '');
    const nsa = normalized.includes('NSA') || normalized === 'ENDC';
    const sa = !nsa && (normalized === 'SA' || /(?:NR5G|5G|NR)SA/.test(normalized));
    const lteHint = /LTE|4G/.test(normalized);
    let mode = 'Not reported', explanation = '';
    if (sa) { mode = '5G SA'; explanation = 'Standalone NR · LTE is not an anchor in this mode.'; }
    else if (nr.measured && (nsa || lteHint || lte.measured)) {
      mode = '5G NSA'; explanation = nsa ? 'NR with an LTE anchor.' : 'NSA inferred from the reported LTE and NR measurements.';
    } else if (lte.measured || lteHint) {
      mode = !lte.measured ? '4G · no signal' : lte.carriers.length > 1 && !lte.caInactive ? '4G+' : '4G';
      explanation = !lte.measured ? 'Reported LTE mode; no serving signal is currently measured.' : nsa ? 'The modem reports NSA, but no NR signal is currently measured.' : 'LTE connection.';
    } else if (nr.measured) {
      mode = '5G · mode unreported'; explanation = 'NR is measured; the modem has not confirmed SA or NSA.';
    } else if (nsa) { mode = '5G NSA · no signal'; explanation = 'Reported access mode; no serving signal is currently measured.'; }
    else if (/NO.?SERVICE|OFFLINE|DISCONNECTED|SEARCH/.test(normalized)) { mode = 'No service'; }
    else if (raw) { mode = raw; }
    lte.inUse = !sa && lte.measured;
    nr.inUse = nr.measured;
    const primary = (nr.inUse ? nr : lte.inUse ? lte : {carriers:[]}).carriers.find(carrier => carrier.rsrp !== null) || null;
    return {lte, nr, mode, explanation, primary, sa, hasSignal: nr.measured || lte.inUse};
  }
  const api = {parse};
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.OpenU60Cellular = api;
})();
