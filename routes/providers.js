
// export async function providerGet(req) {
//   /**
//    * @register_router provider
//    * @method GET
//    */
//   try {
//     const r = resolveProvider()
//     return { data: { provider: r.provider, model: r.model, embed_model: r.embedModel, base_url: r.baseUrl ?? null } }
//   } catch (e) { return { status: 500, data: { error: e.message } } }
// }

// export async function providerSet(req) {
//   /**
//    * @register_router provider
//    * @method POST
//    */
//   try {
//     const { provider, model, base_url, api_key, persist = true } = req.body ?? {}
//     if (!provider) return { status: 400, data: { error: '`provider` required' } }
//     const { setProviderOverride, persistProviderConfig } = await import('../llm/provider.js')
//     setProviderOverride({ provider, model, base_url, api_key })
//     if (persist) persistProviderConfig({ provider, model, base_url, api_key })
//     const r = resolveProvider()
//     return { data: { success: true, active: { provider: r.provider, model: r.model, base_url: r.baseUrl }, persisted: persist } }
//   } catch (e) { return { status: 500, data: { error: e.message } } }
// }

// export async function providerModels(req) {
//   /**
//    * @register_router provider/models
//    * @method GET
//    */
//   try {
//     const { listProviderModels } = await import('../llm/provider.js')
//     const { provider: qp, base_url, api_key } = req.query ?? {}
//     const { provider: active } = resolveProvider()
//     return { data: await listProviderModels(qp ?? active, { base_url, api_key }) }
//   } catch (e) { return { status: 500, data: { error: e.message } } }
// }
