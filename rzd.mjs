import { Agent, request } from 'node:https';
import { readFileSync } from 'node:fs';

const ca = readFileSync(new URL('./rzd-root.pem', import.meta.url));
const agent = new Agent({ keepAlive: true, maxSockets: 4 });
const cars = { ReservedSeat: 'platzkart', Compartment: 'coupe', Sedentary: 'seat', Luxury: 'sv', Soft: 'lux' };

function rzd(path, params, body) {
  const url = new URL(path, 'https://ticket.rzd.ru');
  url.search = new URLSearchParams(params);
  const payload = body && JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(url, {
      agent, ca, method: body ? 'POST' : 'GET',
      headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
    }, async response => {
      try {
        if (response.statusCode !== 200) {
          response.resume();
          throw new Error(`РЖД вернул HTTP ${response.statusCode}`);
        }
        let text = '';
        response.setEncoding('utf8');
        for await (const chunk of response) {
          text += chunk;
          if (text.length > 10_000_000) throw new Error('Ответ РЖД слишком большой');
        }
        const data = JSON.parse(text);
        if (data.errorInfo?.Code === 310) return resolve({ Trains: [] });
        if (data.errorInfo) throw new Error(data.errorInfo.Message || 'Ошибка поиска РЖД');
        resolve(data);
      } catch (error) {
        reject(error);
      }
    });
    const deadline = setTimeout(() => req.destroy(new Error('РЖД не ответил за 20 секунд')), 20_000);
    req.once('close', () => clearTimeout(deadline));
    req.once('error', reject);
    req.end(payload);
  });
}

export async function station(name) {
  const suggestions = await rzd('/api/v1/suggests', {
    GroupResults: 'true', RailwaySortPriority: 'true', Query: name, Language: 'ru', TransportType: 'rail',
  });
  const matches = groups => groups.filter(station => station.expressCode &&
    station.name?.toLocaleLowerCase('ru') === name.toLocaleLowerCase('ru'));
  const cities = matches(suggestions.city ?? []);
  const stations = matches(Object.values(suggestions).flat().filter(station => station?.nodeType !== 'city'));
  const found = cities.length ? cities : stations;
  const codes = new Set(found.map(station => station.expressCode));
  if (codes.size !== 1 || !found[0].nodeId) throw new Error(`Уточни название станции «${name}»`);
  return found[0];
}

export async function trainsOnDate(origin, destination, date, passengers) {
  const result = await rzd('/api/v1/railway-service/prices/train-pricing', {
    service_provider: 'B2B_RZD', getByLocalTime: true, carGrouping: 'DontGroup', origin, destination,
    departureDate: date, carIssuingType: 'Passenger', getTrainsFromSchedule: false,
    adultPassengersQuantity: passengers, childrenPassengersQuantity: 0, hasPlacesForLargeFamily: false,
  });
  if (!Array.isArray(result.Trains) || result.NotAllTrainsReturned) throw new Error('РЖД вернул неполную выдачу поездов');
  return result.Trains;
}

export function departure(train) {
  const date = train.LocalDepartureDateTime ?? train.DepartureDateTime;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(date)) throw new Error('РЖД вернул неизвестный формат даты отправления');
  return date;
}

export function isCppkExpress(train) {
  const number = train.DisplayTrainNumber ?? train.TrainNumber ?? '';
  return train.IsSuburban === true && /^7\d{3}$/.test(number) &&
    [train.Carriers, train.CarrierDisplayNames].some(labels => labels?.includes('ЦППК')) &&
    train.CarGroups?.some(group => group.CarType === 'Sedentary');
}

export function trainLink(from, to, day, passengers, train) {
  const route = [from.nodeId, to.nodeId, day].map(encodeURIComponent).join('/');
  const link = new URL(`https://ticket.rzd.ru/searchresults/v/1/${route}`);
  link.searchParams.set('adult', passengers);
  link.searchParams.set('aim', 'social-media');
  link.searchParams.set('trainNumber', train.TrainNumber);
  return link.href;
}

export async function seatsOnTrain(train, from, to) {
  const departureDate = departure(train);
  const result = await rzd('/apib2b/p/Railway/V1/Search/CarPricing', {
    service_provider: train.ServiceProvider || 'B2B_RZD', isBonusPurchase: false,
  }, {
    OriginCode: train.OriginStationCode, DestinationCode: train.DestinationStationCode, Provider: train.Provider,
    DepartureDate: departureDate, TrainNumber: train.TrainNumber,
    CarIssuingType: train.ServiceProvider === 'B2B_IM' ? 'NoValue' : 'Passenger',
  });
  if (!Array.isArray(result.Cars)) throw new Error('РЖД не вернул данные вагонов');
  const wagons = new Map();
  for (const row of result.Cars) {
    const car = cars[row.CarType];
    if (!car || row.IsSaleForbidden || row.IsForDisabledPersons || row.PlaceReservationType !== 'Usual' ||
        typeof row.FreePlaces !== 'string' || row.MinPrice !== row.MaxPrice || !Number.isFinite(row.MinPrice)) continue;
    const priceKopecks = Math.round(row.MinPrice * 100);
    if (!Number.isSafeInteger(priceKopecks) || priceKopecks <= 0) continue;

    const wagon = row.CarNumber;
    if (!wagons.has(wagon)) wagons.set(wagon, {
      from, to, date: departureDate.slice(0, 10), time: departureDate.slice(11, 16),
      train: train.DisplayTrainNumber ?? train.TrainNumber, wagon, car, availableSeats: [],
    });
    const type = row.CarPlaceType ?? '';
    const kind = /upper/i.test(type) ? 'upper' : /lower/i.test(type) ? 'lower' : 'seat';
    const seats = wagons.get(wagon).availableSeats;
    for (const place of row.FreePlaces.split(/,\s*/)) {
      if (/^\d+$/.test(place)) seats.push({ number: Number(place), kind, priceKopecks });
    }
  }
  return [...wagons.values()];
}
