import { createServer } from 'node:http';
import { seatsOnTrain, station, trainLink, trainsOnDate } from './rzd.mjs';

const port = Number(process.env.PORT ?? 3087);
const host = process.env.RENDER === 'true' ? '0.0.0.0' : '127.0.0.1';
const fromName = 'Владимир';
const toName = 'Москва';
let lastProbe;

async function checkRzd() {
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' })
    .format(new Date(Date.now() + 2 * 86_400_000));
  const [from, to] = await Promise.all([station(fromName), station(toName)]);
  const trains = await trainsOnDate(from.expressCode, to.expressCode, date, 1);
  const candidates = trains.filter(train => !train.IsFromSchedule && train.CarGroups?.length).slice(0, 6);
  const checks = await Promise.allSettled(candidates.map(train => seatsOnTrain(train, fromName, toName)));
  const offers = checks.flatMap((check, index) => {
    if (check.status !== 'fulfilled') return [];
    return check.value.flatMap(wagon => wagon.availableSeats.map(seat => ({
      train: wagon.train, date: wagon.date, time: wagon.time, wagon: wagon.wagon,
      seat: seat.number, priceKopecks: seat.priceKopecks,
      url: trainLink(from, to, date, 1, candidates[index]),
    })));
  });
  if (!offers.length && checks.some(check => check.status === 'rejected')) {
    throw new Error('РЖД вернул ошибку при проверке вагонов.');
  }
  offers.sort((a, b) => a.priceKopecks - b.priceKopecks);
  return {
    checkedAt: new Date().toISOString(),
    route: [fromName, toName],
    date,
    exactSeatFound: offers.length > 0,
    trainsReturned: trains.length,
    trainsChecked: candidates.length,
    offer: offers[0] ?? null,
  };
}

createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  if (req.method !== 'GET' || !['/', '/probe', '/health'].includes(req.url)) {
    res.writeHead(404).end('{}');
    return;
  }
  if (req.url === '/health') {
    res.end(JSON.stringify({ service: 'rels-render-probe', ok: true }));
    return;
  }
  if (!lastProbe || Date.now() >= lastProbe.expiresAt) {
    const result = checkRzd().then(data => ({ status: 200, data }), error => ({
      status: 502,
      data: { checkedAt: new Date().toISOString(), error: error.message },
    }));
    lastProbe = { expiresAt: Date.now() + 5 * 60_000, result };
  }
  const { status, data } = await lastProbe.result;
  res.writeHead(status).end(JSON.stringify(data));
}).listen(port, host, () => console.log(`Listening on ${port}`));
