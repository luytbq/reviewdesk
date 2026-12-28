/**
 * Files that hold keys and passwords rather than prose. Reviewdesk does not
 * list, search, open, write or serve them unless started with --serve-secrets,
 * whatever plugin claims them: once files beyond markdown can be viewed, a
 * tunnel or a shared screen would otherwise show them with one click.
 *
 * Judged on the base name alone, case folded, since a key keeps its name
 * wherever it is copied: .env and .env.<anything>, *.pem and *.key, an ssh
 * private key (id_rsa, id_dsa, id_ecdsa, id_ed25519, never the .pub), and a
 * credentials file such as the one the AWS command line keeps.
 */
const NAMES = new Set(['.env', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'credentials', 'credentials.json']);
const EXTENSIONS = ['.pem', '.key'];

export function isSecretName(name) {
  const lower = name.toLowerCase();
  return NAMES.has(lower) || lower.startsWith('.env.') || EXTENSIONS.some((ext) => lower.endsWith(ext));
}
