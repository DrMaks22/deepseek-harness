/** Dictation in a live question edits only that answer until the user submits it. */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright'
import { expect, it, onTestFailed, onTestFinished, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-experimental-speech-to-text'
import type { SpeechInput, SpeechProviderId } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { fixtureUserPrompts, launchWebScaffold, selectedSessionFixture, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, pinBrowserClock, pinHostClock, saveFailureShot } from './support.ts'

const QUESTION_RECORDING = fileURLToPath(new URL('../../../snapshots/web/question-composer/session.v4.jsonl', import.meta.url))
const VOICE_BUNDLE = fileURLToPath(new URL('../../../packages/experimental/voice-input-bundle', import.meta.url))
const LOCAL_ONLY_OVERLAY = fileURLToPath(new URL('./fixtures/question-voice/cordis.patch.yml', import.meta.url))

it.skipIf(webSnapshotMode() === 'record')('keeps dictated text and selected options in the question until explicit submission', async () => {
  const fixture = await selectedSessionFixture(QUESTION_RECORDING)
  const [prompt] = fixtureUserPrompts(await readFile(fixture, 'utf8'))
  if (prompt === undefined) throw new Error('Question replay fixture has no user prompt')

  const clock = pinHostClock()
  const resources: { scaffold?: WebScaffold; browser?: Browser } = {}
  onTestFinished(async () => {
    try { await resources.browser?.close() } finally {
      try { await resources.scaffold?.close() } finally { clock.mockRestore() }
    }
  })
  const scaffold = await launchWebScaffold({
    profile: { packages: [{ dir: VOICE_BUNDLE, enabled: true }] },
    extraOverlayPath: LOCAL_ONLY_OVERLAY,
    replayFixture: fixture,
    compareReplaySession: 'read-only',
    paceMs: 15,
  })
  resources.scaffold = scaffold

  const recognize = vi.fn(async (_input: SpeechInput) => ({
    text: 'accessibility notes', audioSeconds: 0.3, inferenceSeconds: 0.1,
  }))
  await scaffold.ctx.plugin({ inject: ['speechToText'], apply(ctx) {
    ctx.effect(() => ctx.speechToText.register({
      info: { id: brandString<SpeechProviderId>('sensevoice-local'), name: 'Recorded recognizer', location: 'host-local', languages: ['auto'] },
      transcribe: recognize,
    }))
  } })
  const events: SessionEvent[] = []
  scaffold.ctx.on('session/event', (_session, event) => { events.push(event) })

  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] })
  resources.browser = browser
  const page = await newEnglishPage(browser)
  await pinBrowserClock(page)
  const tripwire = watchConsole(page)
  onTestFailed(() => saveFailureShot(page, 'web-e2e-question-voice'))
  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await connectFreshWorkspace(page, scaffold.workspaceCwd)

  const chatInput = page.locator('[data-composer-input]').first()
  await chatInput.fill(prompt)
  await chatInput.press('Enter')

  const question = page.locator('[data-question-key]')
  await question.getByRole('heading', { name: 'Which color do you prefer?' }).waitFor({ timeout: 30_000 })
  const blue = question.getByRole('checkbox', { name: 'Blue', exact: true })
  const green = question.getByRole('checkbox', { name: 'Green', exact: true })
  await blue.click()
  const custom = question.getByRole('textbox')
  await custom.fill('Include ')
  await custom.press('End')
  const mic = question.getByRole('button', { name: 'Start recording', exact: true })
  const stop = question.getByRole('button', { name: 'Stop', exact: true })
  const cancel = question.getByRole('button', { name: 'Cancel', exact: true })
  const waveform = question.getByRole('img', { name: 'Recording…', exact: true })
  const checkRecordingLayout = async (width: number): Promise<void> => {
    await waveform.waitFor()
    const [field, wave, cancelBox, stopBox] = await Promise.all([custom, waveform, cancel, stop].map(control => control.boundingBox()))
    if (!field || !wave || !cancelBox || !stopBox) throw new Error('Recording controls must be visible')
    expect(Math.abs(wave.x - field.x)).toBeLessThan(2)
    expect(wave.width).toBeGreaterThan(field.width / 2)
    expect(wave.y).toBeGreaterThanOrEqual(field.y + field.height)
    expect(wave.x + wave.width).toBeLessThanOrEqual(cancelBox.x)
    expect(cancelBox.x + cancelBox.width).toBeLessThanOrEqual(stopBox.x)
    expect(stopBox.x + stopBox.width).toBeLessThanOrEqual(width)
    expect(await stop.innerText()).toBe('')
    const recordingStatus = question.getByRole('status').filter({ hasText: 'Recording…' })
    expect(await recordingStatus.evaluate(node => node.getBoundingClientRect().height)).toBeLessThanOrEqual(1)
  }
  await page.setViewportSize({ width: 1024, height: 900 })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
  await expect.poll(() => page.locator('body').getAttribute('data-ds-dark-theme')).toBeNull()
  await mic.press('Space', { timeout: 15_000 })
  await checkRecordingLayout(1024)
  await cancel.click()
  await mic.waitFor()
  expect(await custom.inputValue()).toBe('Include ')
  expect(recognize).not.toHaveBeenCalled()

  await page.setViewportSize({ width: 390, height: 900 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect.poll(() => page.locator('body').getAttribute('data-ds-dark-theme')).toBe('')
  await mic.press('Space')
  await checkRecordingLayout(390)
  await expect.poll(() => cancel.evaluate(element => element === document.activeElement)).toBe(true)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await waveform.waitFor({ state: 'hidden' })
  expect(await cancel.isVisible()).toBe(true)
  expect(await stop.isVisible()).toBe(true)
  // Let the fake microphone produce PCM frames before stopping the recording.
  await page.waitForTimeout(300)
  await stop.click()

  await expect.poll(() => custom.inputValue(), { timeout: 15_000 }).toBe('Include accessibility notes')
  expect(await custom.evaluate(element => element === document.activeElement)).toBe(true)
  await mic.waitFor()
  expect(await question.locator('[data-voice-activity]').count()).toBe(0)
  expect(recognize).toHaveBeenCalledOnce()
  const audio = recognize.mock.calls[0]![0].audio
  expect(audio.byteLength).toBeGreaterThan(44)
  expect(Buffer.from(audio).toString('ascii', 0, 4)).toBe('RIFF')
  expect(await blue.getAttribute('aria-checked')).toBe('true')
  expect(await green.getAttribute('aria-checked')).toBe('false')
  expect(events.filter(event => event.type === 'tool/result')).toEqual([])
  expect(events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')).toHaveLength(1)
  const reply = page.locator('[data-question-reply]')
  expect(await reply.count()).toBe(0)

  const submit = question.getByRole('button', { name: 'Submit', exact: true })
  await Promise.all([scaffold.whenTurnSettled(), submit.click()])
  await page.getByText('DONE', { exact: true }).waitFor()
  await reply.getByText('Blue, Include accessibility notes', { exact: true }).waitFor()
  expect(await question.count()).toBe(0)
  expect(await reply.getByRole('button', { name: 'Start recording', exact: true }).count()).toBe(0)
  await chatInput.waitFor()
  expect((await chatInput.innerText()).trim()).toBe('')
  expect(tripwire.pageErrors).toEqual([])
  expect(tripwire.warnings).toEqual([])
}, 120_000)
