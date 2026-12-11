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
        const inspection = await remember('青岚项目现场验收',
          '青岚项目在七月十五日安排了现场验收。验收负责人是陈敏。')
        await remember('青岚项目预算', '青岚项目在五月安排了预算评审。')
        const device = await remember('群晖迁移', '我们暂停了群晖迁移，等替换硬盘到货后再恢复。')
        const transfer = await remember('貨車轉運', '貨車轉運於週三下午開始。承辦人是林雅。')
        const mixed = await remember('NAS迁移', '我们暂停了NAS迁移，等替换硬盘到货再继续。')
        await remember('NAS备份', 'NAS备份在周一晚上完成。')
        await fs.mkdir(profile.context, { recursive: true })
        await fs.writeFile(path.join(profile.context, 'atlas.md'),
          '# Atlas navigation project\nThe Atlas project uses an experimental compass.')
        await manager.syncContextFiles(true)

        for (let i = 0; i < 24; i++) {
          await remember('Network backup', 'The network backup completed for host ' + i + '.')
          await remember('网络备份', '网络备份已经完成。主机编号 ' + i + '。')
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

        assert.deepEqual(await recall('现场验收'), [inspection.id])
        assert.deepEqual(await recall('青岚项目现场验收是什么时候？'), [inspection.id])
        assert.deepEqual(await recall('我们为什么暂停了群晖迁移？'), [device.id])
        assert.deepEqual(await recall('我想確認貨車轉運是星期幾開始的？'), [transfer.id])
        assert.deepEqual(await recall('NAS迁移为什么暂停了？'), [mixed.id])
        assert.deepEqual(await recall('NAS 迁移'), [mixed.id])
        assert.deepEqual(await recall('火星基地的供电检修完成了吗？'), [])
        assert.deepEqual(await recall('我们什么时候给麒麟岛网络备份重新排期了？'), [])

        const pack = await manager.buildPlanningMemoryPack(
          'Review current plans and unresolved issues before the next check-in'
        )
        assert(pack.includes('Relevant Memory Chunks:'), pack)
        assert(pack.includes('checking unresolved issues.'), pack)

        const chinesePack = await manager.buildPlanningMemoryPack('青岚项目现场验收是什么时候？')
        assert(chinesePack.includes('七月十五日'), chinesePack)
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
