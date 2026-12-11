import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { execa } from 'execa'
import { it } from 'vitest'

it('recalls stored decisions and planning evidence from partial lexical matches', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-memory-recall-'))

  try {
    // Keep profile paths, native QMD and SQLite, and boot maintenance in the
    // same isolated process so that their files can be removed after it exits.
    await execa(process.execPath, [
      '--import', '@oxc-node/core/register', '--input-type=module', '-e',
      String.raw`
      import assert from 'node:assert/strict'
      import fs from 'node:fs/promises'
      import path from 'node:path'

      import MemoryManager from './server/src/core/memory-manager/memory-manager.ts'
      import { getProfilePaths } from './server/src/core/profile-runtime/profile-paths.ts'
      import { closeQMDStore } from './server/src/core/memory-manager/qmd/qmd-store.ts'

      const profile = getProfilePaths()
      const relativeProfile = path.relative(process.env.LEON_HOME, profile.root)
      assert(!path.isAbsolute(relativeProfile) && !relativeProfile.startsWith('..'))
      const manager = new MemoryManager()
      const remember = (title, content) => manager.remember({
        title, content, scope: 'persistent', kind: 'note', sourceType: 'explicit_user'
      })
      const recall = async (query) => (await manager.recall({
        query, namespaces: ['memory_persistent'], retrievalMode: 'lexical', topK: 6
      })).hits.map(({ itemId }) => itemId)

      try {
        const atlas = await remember('Atlas project',
          'The Atlas project uses a cobalt compass for navigation.')
        const study = await remember('Studio',
          'Lo studio delle medie mobili è sospeso in attesa dei dati.')
        const migration = await remember('NAS migration',
          'We paused the NAS migration until the replacement drive arrives.')
        await remember('NAS backup', 'The NAS backup completed overnight.')
        await fs.mkdir(profile.context, { recursive: true })
        await fs.writeFile(path.join(profile.context, 'atlas.md'),
          '# Atlas navigation project\nThe Atlas project uses an experimental compass.')
        await manager.syncContextFiles(true)

        for (let i = 0; i < 24; i++) {
          await remember('Network backup', 'The network backup completed for host ' + i + '.')
        }
        const content = '# Current plans\nCurrent priorities include checking unresolved issues.'
        await manager.remember({
          content, scope: 'daily', kind: 'summary', sourceType: 'explicit_user',
          dayKey: new Date().toISOString().slice(0, 10)
        })

        const context = await manager.recall({
          query: 'Atlas compass', namespaces: ['context'], retrievalMode: 'lexical'
        })
        assert(context.hits.some((hit) => hit.content.includes('experimental compass')))

        assert.deepEqual(await recall('Atlas compass'), [atlas.id])
        assert.deepEqual(await recall('arrives'), [migration.id])
        assert.deepEqual(await recall(
          'What did we decide about the Atlas navigation project and its compass?'
        ), [atlas.id])
        assert.deepEqual(await recall(
          'Mi ricordi cosa avevamo deciso sulle medie mobili e sullo studio?'
        ), [study.id])
        assert.equal((await recall('Why did we put the NAS migration on hold again?'))[0],
          migration.id)
        assert.deepEqual(await recall('Did we decide between zephyrlantern and myrrharchive?'), [])
        assert.deepEqual(await recall('Did we schedule the network backup for zephyrlantern?'), [])

        const pack = await manager.buildPlanningMemoryPack(
          'Review current plans and unresolved issues before the next check-in'
        )
        assert(pack.includes('Relevant Memory Chunks:'), pack)
        assert(pack.includes('checking unresolved issues.'), pack)
      } finally {
        await closeQMDStore('leon-memory-' + profile.name)
      }
      `
    ], {
      env: {
        LEON_NODE_ENV: 'testing',
        LEON_HOME: path.join(root, 'leon'),
        XDG_CACHE_HOME: path.join(root, 'cache'),
        XDG_CONFIG_HOME: path.join(root, 'config')
      }
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
