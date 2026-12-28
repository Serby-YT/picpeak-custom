const { derivativeKey } = require('../imageProcessor');

describe('derivativeKey', () => {
  it('tells the same camera name in two galleries apart, and leaves old files as they were', () => {
    expect(derivativeKey('/s/events/active/remus/originals/SRB_0001.jpg')).toBe('remus__SRB_0001.jpg');
    expect(derivativeKey('/s/events/active/adrien/originals/SRB_0001.jpg')).toBe('adrien__SRB_0001.jpg');
    expect(derivativeKey('/s/events/active/remus/Remus_0001.jpg')).toBe('Remus_0001.jpg');
  });
});
