import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import type * as NodeFiles from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';

/** The controller CA is root-owned; a test user cannot create that, so only the reported uid is stubbed. */
vi.mock('node:fs/promises', async (importOriginal) => {
  const files = await importOriginal<typeof NodeFiles>();
  return {
    ...files,
    open: async (
      path: Parameters<typeof NodeFiles.open>[0],
      flags: Parameters<typeof NodeFiles.open>[1],
      mode: Parameters<typeof NodeFiles.open>[2],
    ) => {
      const handle = await files.open(path, flags, mode);
      const inspect = handle.stat.bind(handle);
      return Object.assign(handle, {
        stat: async () => Object.assign(await inspect(), { uid: 0 }),
      });
    },
  };
});

import { readControllerModelCa } from './model.ts';
import { ControllerAccessError } from './control-access.ts';

const certificate = `-----BEGIN CERTIFICATE-----
MIIC8DCCAdigAwIBAgIURBuYeLIsmgAtaXBeSDTfXSG9XI4wDQYJKoZIhvcNAQEL
BQAwFzEVMBMGA1UEAwwMbWFsbS10ZXN0LWNhMCAXDTI2MTIwNDIzNDE1NFoYDzIx
MjYxMTEwMjM0MTU0WjAXMRUwEwYDVQQDDAxtYWxtLXRlc3QtY2EwggEiMA0GCSqG
SIb3DQEBAQUAA4IBDwAwggEKAoIBAQCol7M95r8BrlR+DrZ+a1v/96W4hRVlsnEH
yFkwX9g7l2Fb70tYpsNljcY6kYjOjsU6j02sZ/P3zpwqvXzcaEUIDxmMzOuRQL3I
VmJs5bO3IeMzqM4ELT4U6wQsAHwCR1q3blXI6duh1R/NzAk7paZPuKkLaeyjJqYm
Urev5JfKsQFR70yFxRaMHWzijSTJ6lrX+kyEYN1LWXOH60nXLaTpP4siDudTTRcP
Y/fKoaZD+kGBaLfTv/UP/NFhnPVveLz9L4kZinbB7Cm39qqFXfiDx/bJxUUGDAfc
MoIXHn22e3VG7yl4MM21MfZTU7fXN4c2fxnYlNGfEhcB3nSt0VPLAgMBAAGjMjAw
MB0GA1UdDgQWBBSXlcvBV7ktBlqaExe2Eun4a79+fDAPBgNVHRMBAf8EBTADAQH/
MA0GCSqGSIb3DQEBCwUAA4IBAQBCM6c2LeVcELIYGcESsf5GOV65rMaZZkkribn9
tk8f9eCKS/f9niX0Y8DF5d1yXJhVzduGcLdEV2/Vit0ACNnTDwVBvY99GVCUTox5
Nhy1gTWS0hBAxzPBqc4/Nhcfy6UougYXSUYQxWp/bbcU7iP7Vlgf/0M+D0v7Npq0
qBHTU+7WiCgWveAyL1cxV3NbCq3Alz/R0sslZ+sjkcNCoVq9kfqvko6y5GMjqQvo
YszFOnq67YtXaRbN7cDyrvpWumvseMfCDHMTZkRaCSiWRkPGW3yjvRbsnwbIzEpm
KpCpW6qeuNhbPeaRVA12svUbsDD51OrZKZZoYZ33RMh0QmL7
-----END CERTIFICATE-----`;

// Resolve the temporary root so a macOS /private/tmp prefix never looks like a link escape.
const createMount = async () => {
  const root = await realpath(await mkdtemp('/tmp/malm-model-'));
  const mount = join(root, 'model-ca');
  await mkdir(mount);
  return { root, mount };
};

test('reads a projected model CA through its mount link', async () => {
  const { root, mount } = await createMount();
  try {
    const version = '..2026_12_05_00_00_00.0000000000';
    await mkdir(join(mount, version));
    await writeFile(join(mount, version, 'model-ca.crt'), certificate);
    await symlink(version, join(mount, '..data'));
    await symlink(join('..data', 'model-ca.crt'), join(mount, 'model-ca.crt'));
    await expect(readControllerModelCa(join(mount, 'model-ca.crt'))).resolves.toBe(certificate);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('refuses a model CA link that escapes its mount', async () => {
  const { root, mount } = await createMount();
  try {
    const outside = join(root, 'outside-ca.crt');
    await writeFile(outside, certificate);
    const configured = join(mount, 'model-ca.crt');
    await symlink(outside, configured);
    const error = await readControllerModelCa(configured).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(ControllerAccessError);
    if (!(error instanceof ControllerAccessError)) {
      throw error;
    }
    expect({ code: error.code, message: error.message }).toStrictEqual({
      code: 'CONTROLLER_MODEL_CA_REDIRECTED',
      message: `CONTROLLER_MODEL_CA_REDIRECTED: CONTROLLER_MODEL_CA_FILE at ${configured} must resolve inside its own mount, not ${outside}.`,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
