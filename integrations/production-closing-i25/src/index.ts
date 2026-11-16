import { getApps, initializeApp } from 'firebase-admin/app'

if (getApps().length === 0) initializeApp()

export { productionReceiptCommand } from './productionReceiptCommand.js'
export { productionClosingCommand } from './productionClosingCommand.js'
