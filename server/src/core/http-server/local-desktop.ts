import type { FastifyRequest } from 'fastify'

import { NetworkHelper } from '@/helpers/network-helper'

/** Only direct loopback connections can reach the server's graphical session. */
export function hasLocalDesktop(request: FastifyRequest): boolean {
  const { hostname, headers } = request
  return NetworkHelper.isLoopbackAddress(request.raw.socket.remoteAddress ?? '') &&
    (hostname === 'localhost' || hostname === '[::1]' || NetworkHelper.isLoopbackAddress(hostname)) &&
    !headers.forwarded && !headers['x-forwarded-for'] && !headers['x-forwarded-host'] && !headers['x-forwarded-proto'] &&
    (process.platform !== 'linux' || Boolean(process.env['DISPLAY'] || process.env['WAYLAND_DISPLAY']))
}
