import { DEFAULT_MAX_STREAMS, maxStreamsValue } from './open-streams';

describe('EVENTS_MAX_STREAMS', () => {
  it.each([
    [undefined, DEFAULT_MAX_STREAMS],
    ['', DEFAULT_MAX_STREAMS],
    ['  ', DEFAULT_MAX_STREAMS],
    ['1', 1],
    [' 25 ', 25],
  ])('reads %j as %d', (value, streams) => {
    expect(maxStreamsValue({ EVENTS_MAX_STREAMS: value })).toBe(streams);
  });

  // None would leave every browser without the live changes, and a typo, the API without a limit.
  it.each(['0', '-1', '2.5', '1e3', 'diez', '99999999999999999999'])('refuses %j', (value) => {
    expect(maxStreamsValue({ EVENTS_MAX_STREAMS: value })).toBeNull();
  });
});
