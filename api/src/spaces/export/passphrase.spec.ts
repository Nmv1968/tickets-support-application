import { refuseWeakPassphrase } from './passphrase';

describe('the passphrase of a new package', () => {
  it('has the rules of a new password', () => {
    expect(() => refuseWeakPassphrase('una frase larga de prueba')).not.toThrow();
    for (const weak of ['', 'corta', '        ', 'ab      ']) expect(() => refuseWeakPassphrase(weak)).toThrow('al menos');
    for (const common of ['1234567890', 'contraseña123']) expect(() => refuseWeakPassphrase(common)).toThrow('se adivina enseguida');
    expect(() => refuseWeakPassphrase('x'.repeat(201))).toThrow('hasta 200 caracteres');
  });
});
