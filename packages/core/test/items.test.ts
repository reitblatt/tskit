// Item data as Coop stores it (~/coop server/services/itemProcessingService/fieldTypeHandlers.ts),
// and comparing it with what the app sent.
import { describe, expect, it } from 'vitest';

import { coopDateTime, defineConfig, type EntityConfig, type EntityData, toCoopItem, versionHash } from '@tskit/core';

const config = defineConfig({
  coop: { url: 'http://coop.test' },
  webhookUrl: 'http://app.test/tskit/webhook',
  entities: {
    user: { kind: 'user', fields: { name: 'string' } },
    thing: {
      kind: 'content',
      fields: {
        at: 'datetime',
        count: 'number',
        flag: 'boolean',
        code: 'id',
        mail: 'email',
        ip: 'ip',
        link: 'url',
        picture: 'image',
        title: 'string',
        owner: 'ref:user',
      },
    },
  },
  policies: {},
  actions: {},
});
const state = { itemTypes: { user: 'T_user', thing: 'T_thing' } };
const send = (data: Record<string, unknown>) => toCoopItem(config, state, { entity: 'thing', id: 't1' }, data).data;
const thing = config.entities.thing;

describe('toCoopItem sends values in the form Coop stores them', () => {
  it.each([
    ['2026-12-01T10:00:00Z', '2026-12-01T10:00:00.000Z'],
    ['2026-12-01T12:00:00+02:00', '2026-12-01T10:00:00.000Z'],
    ['2026-12-01T05:30:00-0430', '2026-12-01T10:00:00.000Z'],
    // No offset is UTC to Coop (date-fns parseJSON), whatever the app server's time zone.
    ['2026-12-01 10:00:00', '2026-12-01T10:00:00.000Z'],
    ['2026-12-01T10:00:00.1234567', '2026-12-01T10:00:00.123Z'],
  ])('datetime %s → %s', (given, stored) => {
    expect(send({ at: given }).at).toBe(stored);
    expect(coopDateTime(given)).toBe(stored);
  });

  it('datetimes from Date and epoch ms; a string Coop cannot parse is sent as it is (Coop rejects it)', () => {
    expect(send({ at: new Date(Date.UTC(2026, 11, 1, 10)) }).at).toBe('2026-12-01T10:00:00.000Z');
    expect(send({ at: Date.UTC(2026, 11, 1, 10) }).at).toBe('2026-12-01T10:00:00.000Z');
    expect(send({ at: '2026-12-01' }).at).toBe('2026-12-01');
  });

  it("numbers, Coop's boolean-like strings, numeric ids, trimmed emails and IPs; blanks are missing", () => {
    expect(send({ count: '12', flag: 'false', code: 7, mail: ' a@b.test ', ip: ' 10.0.0.1 ' })).toEqual({
      count: 12,
      flag: false,
      code: '7',
      mail: 'a@b.test',
      ip: '10.0.0.1',
    });
    expect(send({ flag: '1' }).flag).toBe(true);
    expect(send({ flag: 0 }).flag).toBe(false);
    // Not a boolean Coop recognises: sent unchanged for Coop to reject, never coerced to true.
    expect(send({ flag: 'no' }).flag).toBe('no');
    expect(send({ flag: 'off' }).flag).toBe('off');
    expect(send({ at: '', link: ' ', mail: '', ip: '', title: '' })).toEqual({ title: '' });
  });
});

const same = (entity: EntityConfig, a: EntityData, b: EntityData) => versionHash(entity, a) === versionHash(entity, b);

describe('versionHash', () => {
  const sent = send({
    at: '2026-12-01 10:00:00',
    count: 3,
    flag: true,
    link: 'https://example.com/a?id=1',
    picture: 'http://app.test/media/t1.png?sig=a&exp=1',
    title: 'hello',
    owner: 'u1',
  });
  // What Coop sends back in an Ignore body for that submission.
  const coop = {
    at: '2026-12-01T10:00:00.000Z',
    count: 3,
    flag: true,
    link: 'https://example.com/a?id=1',
    picture: { url: 'http://app.test/media/t1.png?sig=b&exp=2', hashes: { pdq: 'f0' }, matchedBanks: [] },
    title: 'hello',
    owner: { id: 'u1', typeId: 'T_user' },
    notInSchema: 'kept by Coop',
  };

  it("matches Coop's stored copy, media re-signed", () => {
    expect(same(thing, sent, coop)).toBe(true);
  });

  it('compares datetimes as instants for rows sent before values were normalized', () => {
    expect(same(thing, { ...sent, at: '2026-12-01T12:00:00+02:00' }, coop)).toBe(true);
    expect(same(thing, sent, { ...coop, at: '2026-12-01T10:00:01.000Z' })).toBe(false);
  });

  it('a field cleared in the newer version is a difference', () => {
    const { title: _title, ...cleared } = sent;
    expect(same(thing, cleared, coop)).toBe(false);
    const { title: _t, ...coopWithout } = coop;
    expect(same(thing, sent, coopWithout)).toBe(false);
  });

  it('a url field compares its query; only media fields ignore it', () => {
    expect(same(thing, sent, { ...coop, link: 'https://example.com/a?id=2' })).toBe(false);
    expect(same(thing, sent, { ...coop, picture: { url: 'http://app.test/media/t2.png?sig=a&exp=1' } })).toBe(false);
  });

  it('leaves out the isDeleted role and the unversioned fields', () => {
    const lenient = { ...thing, roles: { isDeleted: 'flag' }, unversioned: ['count'] };
    expect(same(thing, sent, { ...coop, flag: false })).toBe(false);
    expect(same(lenient, sent, { ...coop, flag: false, count: 4 })).toBe(true);
    expect(same(lenient, sent, { ...coop, title: 'edited' })).toBe(false);
  });

  it('an entity with a ref field and a mediaUrl-mapped media field: the Ignore for the sent version matches, an edited one does not', () => {
    const mediaUrl = (ref: { id: string }, field: string, value: unknown) => `https://cdn.test/${ref.id}/${field}/${String(value)}?sig=${Math.random()}`;
    const sentData = toCoopItem(config, state, { entity: 'thing', id: 't1' }, { picture: 'key-1', owner: 'u1', title: 'hello' }, mediaUrl).data;
    const ignore = { picture: { url: 'https://cdn.test/t1/picture/key-1?sig=other', hashes: {}, matchedBanks: [] }, owner: { id: 'u1', typeId: 'T_user' }, title: 'hello' };
    expect(same(thing, sentData, ignore)).toBe(true);
    expect(same(thing, sentData, { ...ignore, picture: { url: 'https://cdn.test/t1/picture/key-2?sig=x' } })).toBe(false);
    expect(same(thing, sentData, { ...ignore, owner: { id: 'u2', typeId: 'T_user' } })).toBe(false);
  });
});
