import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ChimeAccessory, chimeVolume, isUnderstoodChime } from '../src/accessories/chime.js'
import { WRITE_GRACE_MS } from '../src/accessories/write-grace.js'
import { C, FakeAccessory, FakeHapStatusError, hap, hapSet, S } from './fake-hap.js'

const chimes = JSON.parse(readFileSync('test/fixtures/chimes.json', 'utf8'))
const dingDong = chimes[0]

const api = { hap } as never
const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  success: vi.fn(),
}

function setup(
  device: Record<string, unknown>,
  options: {
    patchChime?: (id: string, patch: Record<string, unknown>) => Promise<unknown>
    now?: () => number
  } = {},
) {
  const patchChime = vi.fn(options.patchChime ?? (async () => ({})))
  const accessory = new FakeAccessory()
  const chimeAccessory = new ChimeAccessory({
    api,
    log: log as never,
    accessory: accessory as never,
    writer: { patchChime },
    now: options.now,
  })
  const sync = (next: Record<string, unknown> = device) => chimeAccessory.sync(next)
  sync()
  return {
    accessory,
    chimeAccessory,
    sync,
    patchChime,
  }
}

function writtenVolumes(patchChime: ReturnType<typeof vi.fn>): number[] {
  return patchChime.mock.calls.map(([, patch]) => (patch.ringSettings as { volume: number }[])[0]!.volume)
}

describe('chimeVolume', () => {
  it('reads the loudest paired ring', () => {
    expect(chimeVolume(dingDong)).toBe(80)
    expect(chimeVolume({
      ringSettings: [
        { volume: 20 },
        { volume: 65 },
      ],
    })).toBe(65)
  })

  it('is silent when there are no ring settings or they are malformed', () => {
    expect(chimeVolume({})).toBe(0)
    expect(chimeVolume({ ringSettings: 'nope' })).toBe(0)
    expect(chimeVolume({
      ringSettings: [{}, 7],
    })).toBe(0)
  })
})

describe('isUnderstoodChime', () => {
  it('is true only when ring settings are present', () => {
    expect(isUnderstoodChime(dingDong)).toBe(true)
    expect(isUnderstoodChime({ id: 'x' })).toBe(false)
  })
})

describe('chimeAccessory', () => {
  beforeEach(() => vi.clearAllMocks())

  it('builds a volume Lightbulb and accessory information', () => {
    const { accessory } = setup(dingDong)
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!

    expect(bulb).toBeDefined()
    expect(bulb.valueOf_(C.On)).toBe(true)
    expect(bulb.valueOf_(C.Brightness)).toBe(80)
    expect(accessory.getService(S.AccessoryInformation)?.valueOf_(C.SerialNumber)).toBe(dingDong.mac)
    expect(accessory.getService(S.AccessoryInformation)?.valueOf_(C.Model)).toBe('chime')
  })

  it('sanitizes and surrogate-safely bounds long chime service names', () => {
    const { accessory } = setup({
      ...dingDong,
      name: `${'C'.repeat(47)}🔔\n\u202Eextra`,
    })
    expect(accessory.getServiceById(S.Lightbulb, 'chime-volume')?.displayName).toBe(`${'C'.repeat(47)} Volume`)
  })

  it('reads off when every ring is silent', () => {
    const { accessory } = setup({
      ...dingDong,
      ringSettings: [
        { cameraId: 'c', volume: 0, repeatTimes: 1 },
      ],
    })
    expect(accessory.getServiceById(S.Lightbulb, 'chime-volume')!.valueOf_(C.On)).toBe(false)
  })

  it('is idempotent — a second sync adds nothing and leaves working handlers', async () => {
    const { accessory, sync, patchChime } = setup(dingDong)
    const before = accessory.services.length
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!

    sync()
    sync()

    expect(accessory.services.length).toBe(before)
    expect(accessory.getServiceById(S.Lightbulb, 'chime-volume')).toBe(bulb)
    await bulb.getCharacteristic(C.Brightness).setHandler!(30)
    expect(patchChime).toHaveBeenCalledTimes(1)
  })

  it('preserves ring fields, writes the exact brightness as volume, and updates context optimistically', async () => {
    const { accessory, patchChime } = setup(dingDong)
    await accessory.getServiceById(S.Lightbulb, 'chime-volume')!.getCharacteristic(C.Brightness).setHandler!(55)
    expect(patchChime).toHaveBeenCalledWith(dingDong.id, {
      ringSettings: [
        { cameraId: '1caae4537220700882c792db', repeatTimes: 1, volume: 55 },
      ],
    })
    expect(accessory.context.device).toMatchObject({
      ringSettings: [
        { cameraId: '1caae4537220700882c792db', repeatTimes: 1, volume: 55 },
      ],
    })
  })

  it('restores full volume when switched on from silent', async () => {
    const silent = {
      ...dingDong,
      ringSettings: [
        { cameraId: 'c', volume: 0, repeatTimes: 1 },
      ],
    }
    const { accessory, patchChime } = setup(silent)
    await accessory.getServiceById(S.Lightbulb, 'chime-volume')!.getCharacteristic(C.On).setHandler!(true)
    expect(writtenVolumes(patchChime)).toEqual([100])
  })

  it('silences on a switch-off', async () => {
    const { accessory, patchChime } = setup(dingDong)
    await accessory.getServiceById(S.Lightbulb, 'chime-volume')!.getCharacteristic(C.On).setHandler!(false)
    expect(writtenVolumes(patchChime)).toEqual([0])
  })

  it('restores the last set brightness across an off then on', async () => {
    const { accessory, patchChime } = setup(dingDong)
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!

    await bulb.getCharacteristic(C.Brightness).setHandler!(40)
    await bulb.getCharacteristic(C.On).setHandler!(false)
    await bulb.getCharacteristic(C.On).setHandler!(true)

    expect(writtenVolumes(patchChime)).toEqual([40, 0, 40])
  })

  it('remembers the audible level after syncing from a muted console echo', async () => {
    const { accessory, sync, patchChime } = setup(dingDong)
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!
    await bulb.getCharacteristic(C.Brightness).setHandler!(40)
    await bulb.getCharacteristic(C.On).setHandler!(false)
    sync({
      ...dingDong,
      ringSettings: [
        { cameraId: 'c', volume: 0, repeatTimes: 1 },
      ],
    })
    await bulb.getCharacteristic(C.On).setHandler!(true)
    expect(writtenVolumes(patchChime)).toEqual([40, 0, 40])
  })

  it('remembers an audible level changed directly in Protect', async () => {
    const { accessory, sync, patchChime } = setup(dingDong)
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!
    sync({
      ...dingDong,
      ringSettings: [
        { cameraId: 'c', volume: 70, repeatTimes: 1 },
      ],
    })
    await bulb.getCharacteristic(C.On).setHandler!(false)
    sync({
      ...dingDong,
      ringSettings: [
        { cameraId: 'c', volume: 0, repeatTimes: 1 },
      ],
    })
    await bulb.getCharacteristic(C.On).setHandler!(true)
    expect(writtenVolumes(patchChime)).toEqual([0, 70])
  })

  it('holds the optimistic volume across stale syncs during Write Grace and yields after expiry', async () => {
    let now = 0
    const { accessory, sync } = setup(dingDong, {
      now: () => now,
    })
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!

    expect(await hapSet(bulb.getCharacteristic(C.Brightness), 40)).toBe(0)

    // Stale echo of the pre-write 80 arrives inside the 10-second Write Grace window.
    now = WRITE_GRACE_MS - 1
    sync(dingDong)
    expect(bulb.valueOf_(C.Brightness)).toBe(40)
    expect(bulb.valueOf_(C.On)).toBe(true)

    // Once Write Grace expires, Console volume wins.
    now = WRITE_GRACE_MS
    sync(dingDong)
    expect(bulb.valueOf_(C.Brightness)).toBe(80)
  })

  it('clears Write Grace and detaches set handlers on dispose', async () => {
    const { accessory, chimeAccessory, sync } = setup(dingDong, {
      now: () => 0,
    })
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!

    await hapSet(bulb.getCharacteristic(C.Brightness), 40)
    chimeAccessory.dispose()

    expect(bulb.getCharacteristic(C.On).setHandler).toBeUndefined()
    expect(bulb.getCharacteristic(C.Brightness).setHandler).toBeUndefined()
    sync(dingDong)
    expect(bulb.valueOf_(C.Brightness)).toBe(80)
  })

  it('reverts the tile when a write fails', async () => {
    const patchChime = vi.fn(async () => {
      throw new Error('console rejected it')
    })
    const { accessory } = setup(dingDong, { patchChime })
    const handler = accessory.getServiceById(S.Lightbulb, 'chime-volume')!.getCharacteristic(C.Brightness).setHandler!

    await expect(handler(30)).rejects.toBeInstanceOf(FakeHapStatusError)
    expect(log.warn).toHaveBeenCalled()
  })

  it('coalesces an On and Brightness write in the same tick into one volume update', async () => {
    const silent = {
      ...dingDong,
      ringSettings: [
        { cameraId: 'c', volume: 0, repeatTimes: 1 },
      ],
    }
    const { accessory, patchChime } = setup(silent)
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!

    await Promise.all([
      bulb.getCharacteristic(C.On).setHandler!(true),
      bulb.getCharacteristic(C.Brightness).setHandler!(30),
    ])

    expect(patchChime).toHaveBeenCalledTimes(1)
    expect(writtenVolumes(patchChime)).toEqual([30])
    await new Promise(resolve => setImmediate(resolve))
    expect(bulb.valueOf_(C.On)).toBe(true)
    expect(bulb.valueOf_(C.Brightness)).toBe(30)
  })

  it('coalesces in either order', async () => {
    const { accessory, patchChime } = setup(dingDong)
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!

    await Promise.all([
      bulb.getCharacteristic(C.Brightness).setHandler!(25),
      bulb.getCharacteristic(C.On).setHandler!(true),
    ])

    expect(writtenVolumes(patchChime)).toEqual([25])
  })

  it('lets an Off in the same tick as a Brightness write silence the chime', async () => {
    const { accessory, patchChime } = setup(dingDong)
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!

    await Promise.all([
      bulb.getCharacteristic(C.On).setHandler!(false),
      bulb.getCharacteristic(C.Brightness).setHandler!(60),
    ])

    expect(writtenVolumes(patchChime)).toEqual([0])
  })

  it.each([
    [
      'On with Brightness 0',
      true,
      0,
      false,
      0,
    ],
    [
      'Off with Brightness 60',
      false,
      60,
      false,
      0,
    ],
  ])('shows the real state after HAP commits %s', async (_name, onValue, brightnessValue, expectOn, expectBrightness) => {
    const { accessory } = setup(dingDong)
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!
    const on = bulb.getCharacteristic(C.On)
    const brightness = bulb.getCharacteristic(C.Brightness)
    const hapWrite = async (characteristic: typeof on, value: unknown) => {
      await characteristic.setHandler!(value)
      characteristic.value = value
    }

    await Promise.all([
      hapWrite(on, onValue),
      hapWrite(brightness, brightnessValue),
    ])
    await new Promise(resolve => setImmediate(resolve))

    expect(on.value).toBe(expectOn)
    expect(brightness.value).toBe(expectBrightness)
  })

  it('keeps the newest write on the tile when an older write finishes last', async () => {
    const releases: (() => void)[] = []
    const { accessory } = setup(dingDong, {
      patchChime: () => new Promise<void>((resolve) => {
        releases.push(resolve)
      }),
    })
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!
    const brightness = bulb.getCharacteristic(C.Brightness)
    const tick = () => new Promise(resolve => setImmediate(resolve))

    const older = brightness.setHandler!(10) as Promise<void>
    await tick()
    const newer = brightness.setHandler!(70) as Promise<void>
    await tick()
    expect(releases).toHaveLength(1)
    releases[0]!()
    await older
    brightness.value = 10
    await tick()
    expect(releases).toHaveLength(2)
    releases[1]!()
    await newer
    brightness.value = 70
    await tick()

    expect(bulb.valueOf_(C.Brightness)).toBe(70)
  })

  it('restores a console update that landed while a write was in flight', async () => {
    let release!: () => void
    const { accessory, sync } = setup(dingDong, {
      patchChime: () => new Promise<void>((resolve) => {
        release = resolve
      }),
    })
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!
    const brightness = bulb.getCharacteristic(C.Brightness)
    const tick = () => new Promise(resolve => setImmediate(resolve))

    const write = brightness.setHandler!(30) as Promise<void>
    await tick()
    sync({
      ...dingDong,
      ringSettings: [
        { cameraId: 'c', volume: 45, repeatTimes: 1 },
      ],
    })
    release()
    await write
    brightness.value = 30
    await tick()

    expect(bulb.valueOf_(C.Brightness)).toBe(45)
  })

  it('keeps a console update that lands between a write and its tile correction once Write Grace passes', async () => {
    let now = 0
    const { accessory, sync } = setup(dingDong, {
      now: () => now,
    })
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!

    await bulb.getCharacteristic(C.Brightness).setHandler!(30)
    now = WRITE_GRACE_MS
    sync({
      ...dingDong,
      ringSettings: [
        { cameraId: 'c', volume: 45, repeatTimes: 1 },
      ],
    })
    await new Promise(resolve => setImmediate(resolve))

    expect(bulb.valueOf_(C.Brightness)).toBe(45)
  })

  it('does not leave the tile stuck on No Response after a failed write', async () => {
    const { accessory } = setup(dingDong, {
      patchChime: async () => {
        throw new Error('console rejected it')
      },
    })
    const brightness = accessory.getServiceById(S.Lightbulb, 'chime-volume')!.getCharacteristic(C.Brightness)

    expect(await hapSet(brightness, 30)).toBe(-70402)
    await new Promise(resolve => setImmediate(resolve))

    expect(brightness.statusCode).toBe(0)
    expect(brightness.value).toBe(80)
  })

  it('keeps a successful write when an update repeating the old volume lands mid-write', async () => {
    let release!: () => void
    const { accessory, sync } = setup(dingDong, {
      patchChime: () => new Promise<void>((resolve) => {
        release = resolve
      }),
    })
    const brightness = accessory.getServiceById(S.Lightbulb, 'chime-volume')!.getCharacteristic(C.Brightness)
    const tick = () => new Promise(resolve => setImmediate(resolve))

    const write = hapSet(brightness, 30)
    await tick()
    sync(dingDong)
    release()
    await write
    await tick()

    expect(brightness.value).toBe(30)
  })

  it('collapses writes that arrive during an in-flight write into one', async () => {
    const releases: (() => void)[] = []
    const { accessory, patchChime } = setup(dingDong, {
      patchChime: () => new Promise<void>((resolve) => {
        releases.push(resolve)
      }),
    })
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!
    const brightness = bulb.getCharacteristic(C.Brightness)
    const tick = () => new Promise(resolve => setImmediate(resolve))

    const writes = [
      hapSet(brightness, 10),
    ]
    await tick()
    for (const value of [20, 30, 40]) {
      writes.push(hapSet(brightness, value))
      await tick()
    }
    writes.push(hapSet(bulb.getCharacteristic(C.On), false))
    await tick()
    writes.push(hapSet(brightness, 55))
    await tick()
    releases[0]!()
    await tick()
    releases[1]!()
    expect(await Promise.all(writes)).toEqual([0, 0, 0, 0, 0, 0])

    expect(writtenVolumes(patchChime)).toEqual([10, 55])
  })

  it.each([
    [
      'Brightness 0',
      false,
    ],
    [
      'Off',
      true,
    ],
  ])('restores the last audible level when %s is followed by a bare On in the queue', async (_name, viaOff) => {
    const releases: (() => void)[] = []
    const { accessory, patchChime } = setup(dingDong, {
      patchChime: () => new Promise<void>((resolve) => {
        releases.push(resolve)
      }),
    })
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!
    const tick = () => new Promise(resolve => setImmediate(resolve))

    const writes = [
      hapSet(bulb.getCharacteristic(C.Brightness), 50),
    ]
    await tick()
    writes.push(viaOff
      ? hapSet(bulb.getCharacteristic(C.On), false)
      : hapSet(bulb.getCharacteristic(C.Brightness), 0))
    await tick()
    writes.push(hapSet(bulb.getCharacteristic(C.On), true))
    await tick()
    releases[0]!()
    await tick()
    releases[1]!()
    await Promise.all(writes)

    expect(writtenVolumes(patchChime)).toEqual([50, 50])
  })

  it.each([
    [
      'a volume, then a bare On',
      [
        [
          { brightness: 40 },
        ],
        [
          { on: true },
        ],
      ],
      40,
    ],
    [
      'Off, then On with a volume in one tick',
      [
        [
          { on: false },
        ],
        [
          { on: true },
          { brightness: 60 },
        ],
      ],
      60,
    ],
  ] as const)('sends the newest intent for %s queued behind a slow write', async (_name, ticks, expected) => {
    const releases: (() => void)[] = []
    const { accessory, patchChime } = setup(dingDong, {
      patchChime: () => new Promise<void>((resolve) => {
        releases.push(resolve)
      }),
    })
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!
    const tick = () => new Promise(resolve => setImmediate(resolve))
    const send = (change: { on?: boolean, brightness?: number }) => change.on === undefined
      ? hapSet(bulb.getCharacteristic(C.Brightness), change.brightness)
      : hapSet(bulb.getCharacteristic(C.On), change.on)

    const writes = [
      hapSet(bulb.getCharacteristic(C.Brightness), 50),
    ]
    await tick()
    for (const changes of ticks) {
      for (const change of changes)
        writes.push(send(change))
      await tick()
    }
    releases[0]!()
    await tick()
    releases[1]!()
    await Promise.all(writes)

    expect(writtenVolumes(patchChime)).toEqual([50, expected])
  })

  it('still sends a fresh change merged into a queued change that ran out of time', async () => {
    let now = 0
    const releases: (() => void)[] = []
    const { accessory, patchChime } = setup(dingDong, {
      now: () => now,
      patchChime: () => new Promise<void>((resolve) => {
        releases.push(resolve)
      }),
    })
    const brightness = accessory.getServiceById(S.Lightbulb, 'chime-volume')!.getCharacteristic(C.Brightness)
    const tick = () => new Promise(resolve => setImmediate(resolve))

    const first = hapSet(brightness, 10)
    await tick()
    now = 100
    const stale = hapSet(brightness, 20)
    await tick()
    now = 2_200
    const fresh = hapSet(brightness, 70)
    await tick()
    now = 2_500
    releases[0]!()
    await tick()
    releases[1]!()

    expect(await first).toBe(0)
    expect(await stale).toBe(-70402)
    expect(await fresh).toBe(0)
    expect(writtenVolumes(patchChime)).toEqual([10, 70])
  })

  it('fails a queued write fast once it has waited past what HAP allows', async () => {
    let now = 0
    let release!: () => void
    const { accessory, patchChime } = setup(dingDong, {
      now: () => now,
      patchChime: () => new Promise<void>((resolve) => {
        release = resolve
      }),
    })
    const brightness = accessory.getServiceById(S.Lightbulb, 'chime-volume')!.getCharacteristic(C.Brightness)
    const tick = () => new Promise(resolve => setImmediate(resolve))

    const first = hapSet(brightness, 10)
    await tick()
    const queued = hapSet(brightness, 70)
    await tick()
    now = 2_500
    release()

    expect(await first).toBe(0)
    expect(await queued).toBe(-70402)
    expect(patchChime).toHaveBeenCalledTimes(1)
  })

  it('rejects both coalesced writes when the single update fails', async () => {
    const patchChime = vi.fn(async () => {
      throw new Error('console rejected it')
    })
    const { accessory } = setup(dingDong, { patchChime })
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!

    const results = await Promise.allSettled([
      bulb.getCharacteristic(C.On).setHandler!(true),
      bulb.getCharacteristic(C.Brightness).setHandler!(30),
    ])

    expect(patchChime).toHaveBeenCalledTimes(1)
    for (const result of results) {
      expect(result.status).toBe('rejected')
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(FakeHapStatusError)
    }
    expect(log.warn).toHaveBeenCalledTimes(1)
  })

  it('writes no SerialNumber from a degraded payload', () => {
    const { accessory } = setup({ id: dingDong.id, name: 'Ding Dong' })
    expect(accessory.getServiceById(S.Lightbulb, 'chime-volume')).toBeDefined()
    expect(accessory.getService(S.AccessoryInformation)?.valueOf_(C.SerialNumber)).toBeUndefined()
  })

  it('leaves a degraded payload without ringSettings untouched during Write Grace', async () => {
    let now = 1_000
    const { accessory, sync } = setup(dingDong, {
      now: () => now,
    })
    const bulb = accessory.getServiceById(S.Lightbulb, 'chime-volume')!

    expect(await hapSet(bulb.getCharacteristic(C.Brightness), 75)).toBe(0)

    now = 3_000
    sync({ id: dingDong.id, name: 'Ding Dong' })
    expect(bulb.valueOf_(C.Brightness)).toBe(0)
    expect(bulb.valueOf_(C.On)).toBe(false)
  })

  it('handles dispose before sync, non-record ringSettings during Write Grace, writes without ringSettings, and write failure after dispose', async () => {
    // 1. dispose() before sync() is a safe no-op.
    const accessory = new FakeAccessory()
    const fresh = new ChimeAccessory({
      api,
      log: log as never,
      accessory: accessory as never,
      writer: {
        patchChime: vi.fn(async () => ({})),
      },
    })
    expect(() => fresh.dispose()).not.toThrow()

    // 2. Write Grace preserves non-record elements inside ringSettings.
    let now = 1_000
    const { accessory: graceAcc, sync: graceSync } = setup(dingDong, {
      now: () => now,
    })
    const graceBulb = graceAcc.getServiceById(S.Lightbulb, 'chime-volume')!
    expect(await hapSet(graceBulb.getCharacteristic(C.Brightness), 65)).toBe(0)
    now = 2_000
    graceSync({
      ...dingDong,
      ringSettings: [
        null,
        { cameraId: 'c1', volume: 10 },
      ],
    })
    expect(graceBulb.valueOf_(C.Brightness)).toBe(65)

    // 3. Write on a chime with no ringSettings array sends empty ringSettings.
    const { accessory: degradedAcc, patchChime: degradedPatch } = setup({ id: dingDong.id, name: 'Ding Dong' })
    const degradedBulb = degradedAcc.getServiceById(S.Lightbulb, 'chime-volume')!
    expect(await hapSet(degradedBulb.getCharacteristic(C.Brightness), 40)).toBe(0)
    expect(degradedPatch).toHaveBeenCalledWith(dingDong.id, { ringSettings: [] })

    // 4. Write failing AFTER dispose() (when bulbService is cleared) still rejects waiters cleanly.
    let rejectPatch!: (error: Error) => void
    const { accessory: dispAcc, chimeAccessory: dispChime } = setup(dingDong, {
      patchChime: () => new Promise<void>((_resolve, reject) => {
        rejectPatch = reject
      }),
    })
    const dispBulb = dispAcc.getServiceById(S.Lightbulb, 'chime-volume')!
    const pending = hapSet(dispBulb.getCharacteristic(C.Brightness), 30)
    await new Promise(resolve => setImmediate(resolve))
    dispChime.dispose()
    rejectPatch(new Error('network down'))
    expect(await pending).toBe(-70402)
  })
})
