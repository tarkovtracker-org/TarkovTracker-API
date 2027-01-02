from pathlib import Path
def edit(f,a,b):
 p=Path("pg/src/"+f+".ts");s=p.read_text();assert a in s,a;p.write_text(s.replace(a,b,1))
f='services/api-token'
edit(f,'tokenHash: string','tokenHash: string, p_mode:string, p_perm:string')
edit(f,'rpc/authenticate_api_token','rpc/reserve')
edit(f,'p_token_hash: tokenHash','p_token_hash: tokenHash,p_mode,p_perm,p_agent:env.AGENT,p_full:env.FULL==="yes"')
p=Path('pg/src/services/api-token.ts');s=p.read_text();p.write_text(s[:s.index('  if (\n    (response.status')] +s[s.index('  await requireSupabaseOk'):])
edit(f,'const result = await response.json<unknown>();','const {auth:result,quota} = await response.json<any>();')
edit(f,'return { row, tier };','return { row, tier, quota };')
edit('auth','await sha256(token))','await sha256(token),prefixGameMode,requiredPermission)')
edit('auth',"    const safeToken", """    if(!lookup.quota || typeof lookup.quota.allowed!=='boolean') throw Error('missing reservation');
    const safeToken""")
edit('auth','token: safeToken, tier','token: safeToken, tier, quota:lookup.quota')
edit('authentication','tier: ApiTier\n): Promise<AuthSuccess | Response>', 'tier: ApiTier, daily:any\n): Promise<AuthSuccess | Response>')
edit('authentication','const daily = await dailyQuota(context.env, token.user_id, kind, limit);',"if (daily.limit!==limit || !Number.isInteger(daily.remaining) || !Number.isFinite(daily.resetAt)) throw Error('quota mismatch');")
edit('authentication','at: new Date().toISOString()', 'at: daily.at')
edit('authentication','validation.token, tier);','validation.token, tier, validation.quota);')
edit('services/accounting','  const decision = activity?.decision;',"""  if(env.FULL==='yes') return activity && recordRequestActivity(env,activity,status,userAgent,rawToken,requestOrigin);
  const decision = activity?.decision;""")
edit('authentication','    context.env,\n    context.rawToken,',"""    {...context.env,AGENT:context.request.headers.get('User-Agent')?.trim()},
    context.rawToken,""")
