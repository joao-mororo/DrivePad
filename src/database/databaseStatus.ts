import type Dexie from 'dexie'
import { db } from './db'

/**
 * `blocked`: another tab still holds the previous version of the database and did not
 * let go of it. The update goes on by itself as soon as that tab is closed.
 */
export type DatabaseStatus = 'opening' | 'ready' | 'blocked' | 'failed'

/**
 * Follows the opening of the database, when it may be updated to a new version.
 *
 * The other side (an open tab, when a newer version of the app wants to update the
 * database) is what Dexie does on `versionchange`: it closes the connection once the
 * writes in progress are done, and opens it again on the next use. Nothing is ever
 * forced or deleted from here.
 */
export function createDatabaseStatus(database: Dexie) {
  let status: DatabaseStatus = 'opening'
  const listeners = new Set<() => void>()
  const set = (next: DatabaseStatus) => {
    if (next === status) return
    status = next
    for (const listener of listeners) listener()
  }
  database.on('blocked', () => set('blocked'))
  // On every opening, the ones after a failure included.
  database.on('ready', () => set('ready'), true)
  return {
    getStatus: () => status,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    /** Never rejects. If the update fails, the browser undoes all of it: the data stays as it was. */
    async open(): Promise<void> {
      try {
        await database.open()
      } catch (error) {
        console.error('Could not open the local database', error)
        set('failed')
      }
    },
  }
}

export const databaseStatus = createDatabaseStatus(db)
