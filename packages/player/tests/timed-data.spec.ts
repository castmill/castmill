/* oxlint-disable no-unused-expressions */
import { expect } from 'chai';
import { afterEach, describe, it } from 'mocha';

// Reactive switching on the minute tick is covered by weather.spec.ts (the
// built player; Node resolves solid-js to its non-reactive server build).
import { resolveKey } from '../src/widgets/template/binding';
import { activeEntry } from '../src/widgets/template/data/timed';

const SUNRISE = Date.UTC(2026, 11, 14, 7, 35);
const SUNSET = Date.UTC(2026, 11, 14, 13, 50);

const realNow = Date.now;
const at = (time: number) => {
  Date.now = () => time;
};

const payload = () => ({
  is_day: 0,
  phase: 'night',
  hours: [
    { label: 'Now', glyph: 'moon', glyph_light: 'moon-light' },
    { label: '09:00', glyph: 'sun-deep', glyph_light: 'sun-light' },
  ],
  $at: [
    {
      from: SUNRISE,
      set: {
        is_day: 1,
        phase: 'dawn',
        'hours[0].glyph': 'dawn',
        'hours[1].glyph': { key: 'data.hours[1].glyph_light' },
      },
    },
    { from: SUNSET, set: { phase: 'dusk' } },
  ],
});

describe('Time-phased data ($at)', () => {
  afterEach(() => {
    Date.now = realNow;
  });

  it('applies the latest entry that has started, over the payload', () => {
    const config = { options: {}, data: payload() };
    at(SUNRISE - 60000);
    expect(resolveKey('data.is_day', config, undefined, {})[0]).to.equal(0);
    expect(resolveKey('data.phase', config, undefined, {})[0]).to.equal(
      'night'
    );

    at(SUNRISE + 60000);
    expect(resolveKey('data.is_day', config, undefined, {})[0]).to.equal(1);
    expect(resolveKey('data.phase', config, undefined, {})[0]).to.equal('dawn');
    // A path inside a list, read through the list (as list contexts are).
    const hours = resolveKey('data.hours', config, undefined, {})[0];
    expect(hours[0]).to.deep.equal({
      label: 'Now',
      glyph: 'dawn',
      glyph_light: 'moon-light',
    });
    // A `{ key }` value copies another payload value.
    expect(hours[1].glyph).to.equal('sun-light');

    // Entries do not stack: the sunset entry sets only the phase.
    at(SUNSET);
    expect(resolveKey('data.phase', config, undefined, {})[0]).to.equal('dusk');
    expect(resolveKey('data.is_day', config, undefined, {})[0]).to.equal(0);
    expect(
      resolveKey('data.hours[0].glyph', config, undefined, {})[0]
    ).to.equal('moon');
  });

  it('never changes the payload and reuses the result per entry', () => {
    const config = { options: {}, data: payload() };
    at(SUNRISE + 60000);
    const first = resolveKey('data.hours', config, undefined, {})[0];
    at(SUNRISE + 120000);
    expect(resolveKey('data.hours', config, undefined, {})[0]).to.equal(first);
    expect(config.data.is_day).to.equal(0);
    expect(config.data.hours[0].glyph).to.equal('moon');
  });

  it('reads the payload without usable entries', () => {
    at(SUNSET + 60000);
    const read = (data: any) =>
      resolveKey('data.is_day', { options: {}, data }, undefined, {})[0];
    expect(read({ is_day: 0, $at: [] })).to.equal(0);
    expect(read({ is_day: 0, $at: 'soon' })).to.equal(0);
    expect(read({ is_day: 0, $at: [null, { from: 'x', set: {} }] })).to.equal(
      0
    );
    // Future entries and missing parents leave the payload as sent.
    expect(
      read({ is_day: 0, $at: [{ from: SUNSET + 3600000, set: { is_day: 1 } }] })
    ).to.equal(0);
    expect(
      resolveKey(
        'data.is_day',
        {
          options: {},
          data: { is_day: 0, $at: [{ from: 0, set: { 'nope[3].x': 1 } }] },
        },
        undefined,
        {}
      )[0]
    ).to.equal(0);
    expect(
      activeEntry(
        [
          { from: 5, set: {} },
          { from: 1, set: {} },
        ],
        9
      )
    ).to.equal(0);
  });
});
