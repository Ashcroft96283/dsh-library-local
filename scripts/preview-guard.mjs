/**
 * Loopback preview-only admission. The preview server fixes the peer to owner
 * (unlike DSH's authenticated bridge), so it must reject DNS-rebinding Hosts
 * and foreign Origins itself.
 */
export function previewAdmissionError(headers = {}, port) {
  const expectedHost = `127.0.0.1:${port}`;
  if (headers.host !== expectedHost) {
    return { status: 421, message: '预览服务只接受 127.0.0.1 的精确 Host' };
  }
  if (headers.origin !== undefined && headers.origin !== `http://${expectedHost}`) {
    return { status: 403, message: '预览服务拒绝非同源 Origin' };
  }
  return null;
}
