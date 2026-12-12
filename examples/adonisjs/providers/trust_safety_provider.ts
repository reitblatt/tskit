import { runWorker } from '#start/env'
import type { ApplicationService } from '@adonisjs/core/types'
import type { Worker } from '@adonisjs/queue'
import type { QueueManagerConfig } from '@adonisjs/queue/types'

import type { AppTrustSafety } from '../app/trust_safety.js'

declare module '@adonisjs/core/types' {
  interface ContainerBindings {
    tskit: AppTrustSafety
  }
}

/**
 * The `tskit` container binding (`#services/trust_safety`). In the web process it also runs
 * `ts.ready()` and, unless RUN_WORKER=0, tskit's poller (reports, appeals) and the queue worker
 * (item syncs), as `node ace queue:work` would in a process of its own. Both stop on shutdown,
 * before Lucid closes the pool (providers shut down in reverse order).
 */
export default class TrustSafetyProvider {
  #worker?: Worker
  #working?: Promise<void>

  constructor(protected app: ApplicationService) {}

  register() {
    this.app.container.singleton('tskit', async () => {
      const { makeTrustSafety } = await import('../app/trust_safety.js')
      return makeTrustSafety({ worker: runWorker && this.app.getEnvironment() === 'web' })
    })
  }

  async start() {
    if (this.app.getEnvironment() !== 'web') return
    await (await this.app.container.make('tskit')).ready()
    if (runWorker) await this.#startWorker()
  }

  async shutdown() {
    await this.#worker?.stop()
    await this.#working
    if (this.app.container.hasBinding('tskit')) await (await this.app.container.make('tskit')).close()
  }

  /** What `queue:work` does: the config with its adapters resolved from the container. */
  async #startWorker() {
    const { Worker } = await import('@adonisjs/queue')
    const config = this.app.config.get<QueueManagerConfig>('queue')
    const adapters: QueueManagerConfig['adapters'] = {}
    for (const [name, adapter] of Object.entries(config.adapters)) {
      adapters[name] = typeof adapter === 'function' ? adapter : await (adapter as { resolver: (app: ApplicationService) => Promise<never> }).resolver(this.app)
    }
    const logger = await this.app.container.make('logger')
    this.#worker = new Worker({
      ...config,
      adapters,
      autoLoadJobs: false,
      jobFactory: (JobClass) => this.app.container.make(JobClass),
      logger,
      // Adonis handles SIGTERM and SIGINT, and stops the worker in shutdown().
      worker: { ...config.worker, gracefulShutdown: false },
    })
    this.#working = this.#worker.start(['default']).catch((e) => logger.error({ err: e }, 'queue worker stopped'))
  }
}
