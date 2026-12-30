/** Every browser on an iPhone is Safari inside, with the same sound rules. */
export const isApple = () => navigator.vendor.startsWith('Apple')
export const isPhone = () => isApple() && navigator.maxTouchPoints > 1

/** Whether both sides of a call are on one device, judged by their network addresses. */
export function sameDevice(mine = '', theirs = '') {
  const addresses = (sdp: string, type: string) => [...sdp.matchAll(/^a=candidate:\S+ \d \S+ \d+ (\S+) \d+ typ (\w+)/gm)]
    .filter(match => match[2] === type && !match[1].endsWith('.local')).map(match => match[1])
  const shared = (type: string) => addresses(mine, type).some(address => addresses(theirs, type).includes(address))
  // Two homes can both use 192.168.1.5, so the public address must match too if known.
  const known = addresses(mine, 'srflx').length > 0 && addresses(theirs, 'srflx').length > 0
  return shared('host') && (!known || shared('srflx'))
}
