import { DEV_WEB_ORIGIN, webOrigin } from './web-origin';

describe('webOrigin (ENG-230)', () => {
  it('devuelve WEB_ORIGIN sin la barra final', () => {
    expect(webOrigin({ WEB_ORIGIN: 'https://web.example.com/' })).toBe(
      'https://web.example.com',
    );
  });

  it('fuera de producción, sin la variable, usa localhost', () => {
    expect(webOrigin({ NODE_ENV: 'development' })).toBe(DEV_WEB_ORIGIN);
    expect(webOrigin({})).toBe(DEV_WEB_ORIGIN);
  });

  it('en producción, sin la variable, falla en vez de apuntar a localhost', () => {
    expect(() => webOrigin({ NODE_ENV: 'production' })).toThrow(/WEB_ORIGIN/);
    expect(() =>
      webOrigin({ NODE_ENV: 'production', WEB_ORIGIN: '  ' }),
    ).toThrow(/WEB_ORIGIN/);
  });
});
