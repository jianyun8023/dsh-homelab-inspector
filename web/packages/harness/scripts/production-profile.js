export function renderProductionProfile(source, trustedHosts = '') {
  const hosts = trustedHosts.split(',').map((host) => host.trim()).filter(Boolean)
  if (hosts.some((host) => /[\s/*]/.test(host))) throw new Error('NESTWATCH_TRUSTED_HOSTS must contain exact host names or IPs')
  return source.replaceAll('trustedHosts: [] # NESTWATCH_TRUSTED_HOSTS', `trustedHosts: ${JSON.stringify(hosts)}`)
}
