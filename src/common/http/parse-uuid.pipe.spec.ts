import { BadRequestException } from '@nestjs/common';
import { INVALID_ID_MESSAGE, ParseUuidPipe } from './parse-uuid.pipe';

const meta = { type: 'param' as const, data: 'id' };
const VALID = '0b1652ab-c82c-4b80-b53e-13aec79b5760';

describe('ParseUuidPipe (ENG-296)', () => {
  it('test_should_reject_in_spanish_given_malformed_id', async () => {
    const pipe = new ParseUuidPipe({ version: '4' });

    await expect(pipe.transform('abc', meta)).rejects.toThrow(
      new BadRequestException(INVALID_ID_MESSAGE),
    );
  });

  it('test_should_reject_in_spanish_given_default_options', async () => {
    await expect(new ParseUuidPipe().transform('123', meta)).rejects.toThrow(
      INVALID_ID_MESSAGE,
    );
  });

  it('test_should_accept_given_valid_uuid', async () => {
    const pipe = new ParseUuidPipe({ version: '4' });

    await expect(pipe.transform(VALID, meta)).resolves.toBe(VALID);
    await expect(pipe.transform(VALID.toUpperCase(), meta)).resolves.toBe(
      VALID.toUpperCase(),
    );
  });
});
