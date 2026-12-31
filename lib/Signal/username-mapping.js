const TYPE = 'username-mapping'
const lidKey = lid => { const m = /^(\d+)(?::\d+)?@(?:hosted\.)?lid$/.exec(lid || ''); return m ? `lid:${m[1]}` : null }
const nameKey = username => `name:${username.toLowerCase()}`

export const makeUsernameStore = keys => {
    const read = async key => (await keys.get(TYPE, [key]))?.[key] || null
    let queue = Promise.resolve()
    return {
        store: (lid, username) => {
            const run = queue.then(async () => {
                const key = lidKey(lid)
                if (!key) return
                const id = key.slice(4), name = username?.trim().replace(/^@/, '') || null, old = await read(key)
                if (old === name) return
                const updates = { [key]: name }
                if (old && await read(nameKey(old)) === id) updates[nameKey(old)] = null // still ours, so release it
                if (name) {
                    const owner = await read(nameKey(name))
                    if (owner && owner !== id) updates[`lid:${owner}`] = null // name moved to us
                    updates[nameKey(name)] = id
                }
                await keys.set({ [TYPE]: updates })
            })
            queue = run.catch(() => { })
            return run
        },
        getUsernameForLID: async lid => (lidKey(lid) ? read(lidKey(lid)) : null),
        getLIDForUsername: async username => { const user = await read(nameKey(username.replace(/^@/, ''))); return user ? `${user}@lid` : null }
    }
}