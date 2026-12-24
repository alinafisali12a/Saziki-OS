let restartHandler = null
let isRestarting = false

export const setRestartHandler = (handler) => {
  restartHandler = handler
}

export const requestRestart = async (reason = 'manual') => {
  if (isRestarting) return false
  if (typeof restartHandler !== 'function') return false
  isRestarting = true
  try {
    await restartHandler(reason)
    return true
  } finally {
    isRestarting = false
  }
}

export const isRestartInProgress = () => isRestarting

export default { setRestartHandler, requestRestart, isRestartInProgress }
