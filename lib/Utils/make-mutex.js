export const makeMutex = () => {
    let task = Promise.resolve()
    return {
        mutex(code) {
            task = task.catch(() => { }).then(code)
            return task
        }
    }
}

export const makeKeyedMutex = () => {
    const map = new Map()
    const mutex = (key, code) => {
        const entry = map.get(key) ?? { lock: makeMutex(), pending: 0 }
        map.set(key, entry)
        entry.pending++
        return entry.lock.mutex(code).finally(() => { if (--entry.pending === 0) map.delete(key) })
    }
    const mutexAll = (keys, code) => {
        const sorted = [...new Set(keys)].sort()
        const run = i => i === sorted.length ? code() : mutex(sorted[i], () => run(i + 1))
        return run(0)
    }
    return { mutex, mutexAll }
}