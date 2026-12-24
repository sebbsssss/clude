import { config } from '@clude/shared/config';

/** Where customers write to: the support address, or the public list of issues while there is none. */
export function supportLink(): string {
  const { supportEmail } = config.memoryApi;
  return supportEmail ? `mailto:${supportEmail}` : 'https://github.com/sebbsssss/clude/issues';
}
