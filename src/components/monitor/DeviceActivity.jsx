import { useId, useLayoutEffect, useRef } from 'react';
import { Check } from 'lucide-react';
import { continuesPrinterActivity, getPrinterActivityChange, isOldPrinterActivity } from '../../utils/printerPresentation';

export function DeviceName({ name, abbreviation }) {
  // Keep meaningful suffixes visible when several printers share a long prefix.
  const parts = name.match(/^(.+?)(\d+)$/u);
  return <strong className="device-name" title={abbreviation ? `${name} ${abbreviation}` : name}>
    {parts ? <><span>{parts[1]}</span><b>{parts[2]}</b></> : <span>{name}</span>}
    {abbreviation ? <small className="device-name__abbreviation">{abbreviation}</small> : null}
  </strong>;
}

export function DeviceConnection({ activity }) {
  return <span className="device-transport" data-state={activity.connection}>
    <i aria-hidden="true" />{activity.connectionLabel}
  </span>;
}

export function DeviceLastReport({ activity }) {
  if (activity.clockUncertain) return <span className="device-last-report device-last-report--uncertain">设备上报时间待校准</span>;
  const report = activity.lastReport;
  if (!report?.receivedAt) return <span className="device-last-report">{report?.age || '最近上报时间未知'}</span>;
  return <time className="device-last-report" dateTime={report.receivedAt} title={report.title}>设备上报 · {report.age}</time>;
}

const TOOLPATH = 'M86 46L46 86L46 108L108 46L130 46L47.5 128.5L58.2 139.8L152 46L174 46L71 149L93 149L196 46L218 46L115 149L137 149L227 59L227 81L159 149L181 149L246 84L268 84L203 149L225 149L290 84L312 84L247 149L269 149L350.5 67.5L354 71L354 86L291 149L313 149L354 108';
const RAIL_TIMING = { duration: 460, easing: 'cubic-bezier(.2,.75,.25,1)' };
const FLIP_TIMING = { duration: 370, easing: 'cubic-bezier(.2,.7,.25,1)' };
const SCALE = [0, 20, 40, 60, 80, '100%'];

function PrintingIllustration({ mode, trace, tip }) {
  const id = useId();
  const gradient = `${id}-mint`;
  const toolpath = `${id}-path`;

  return (
    <span className="device-printing-illustration" aria-hidden="true">
      <svg viewBox="15 19 369 157" fill="none" focusable="false">
        <defs>
          <linearGradient id={gradient} x1="46" y1="149" x2="354" y2="46" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#569b7d" />
            <stop offset=".38" stopColor="#78c9a3" />
            <stop offset=".67" stopColor="#a0f5cc" />
            <stop offset="1" stopColor="#68aa90" />
          </linearGradient>
          <path id={toolpath} pathLength="1000" d={TOOLPATH} />
        </defs>
        <path className="device-printing-illustration__bed" d="M25 58L57 26H229L247 44V64H312L334 42H353L374 63V135L340 169H59L25 135Z" />
        <path className="device-printing-illustration__wall" d="M36 62L61 36H225L237 48V74H316L338 52H349L364 67V131L336 159H63L36 131Z" />
        <use className="device-printing-illustration__base" href={`#${toolpath}`} stroke={`url(#${gradient})`} />
        <use className="device-printing-illustration__trace" href={`#${toolpath}`} ref={trace} />
        <use className="device-printing-illustration__tip" href={`#${toolpath}`} ref={tip} />
      </svg>
      {mode === 'full' ? <small>运行示意</small> : null}
    </span>
  );
}

function ActivityEstimate({ estimate, mini }) {
  const hours = Math.floor(estimate.minutes / 60);
  const minutes = estimate.minutes % 60;
  return (
    <span className="device-activity__estimate">
      <small>{mini ? '余' : '预计剩余'}</small>
      <b className="device-activity__eta-time">
        {hours ? <>{hours}<small>小时</small></> : null}
        {minutes}<small>分</small>
      </b>
    </span>
  );
}

function cancelActivityAnimations(animations) {
  for (const animation of animations.current) animation.cancel();
  animations.current = [];
}

export default function DeviceActivity({ activity, mode = 'full', pageScope }) {
  const { displayName, job, jobLabel, progress, archivedProgress, estimate, tone, motion } = activity;
  const previous = useRef(null);
  const digit = useRef(null);
  const oldDigit = useRef(null);
  const fill = useRef(null);
  const edge = useRef(null);
  const leadingLight = useRef(null);
  const trace = useRef(null);
  const tip = useRef(null);
  const completion = useRef(null);
  const pulse = useRef(null);
  const animations = useRef([]);
  const reducedMotion = useRef(null);

  useLayoutEffect(() => {
    const preference = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    reducedMotion.current = preference;
    const onPreferenceChange = (event) => {
      if (event.matches) cancelActivityAnimations(animations);
    };
    preference?.addEventListener?.('change', onPreferenceChange);
    return () => {
      preference?.removeEventListener?.('change', onPreferenceChange);
      cancelActivityAnimations(animations);
    };
  }, []);

  useLayoutEffect(() => {
    const before = previous.current;
    // A keyed overview card can move between its compact and full layout when
    // its job changes. Page changes establish a new observation baseline.
    const samePage = before !== null && before.pageScope === pageScope;
    const oldReport = samePage && isOldPrinterActivity(before.motion, motion);
    const continues = samePage && continuesPrinterActivity(before.motion, motion);
    const highProgress = continues ? before.highProgress : -1;
    let change = samePage && !oldReport ? getPrinterActivityChange(before.motion, motion) : null;
    // If an out-of-order reading was assigned a new local receipt time, returning
    // to a percentage already visited must not replay the animation.
    if (change?.type === 'advance' && progress <= highProgress) change = null;
    if (!oldReport) {
      previous.current = { mode, pageScope, motion, highProgress: Math.max(highProgress, progress ?? -1) };
    }
    if (!change && !oldReport && continues && before.mode === mode && before.motion.job === motion.job
      && before.motion.progress === progress) return;

    cancelActivityAnimations(animations);
    if (!change || reducedMotion.current?.matches) return;

    const play = (node, frames, timing) => {
      if (!node?.animate) return null;
      const animation = node.animate(frames, timing);
      animations.current.push(animation);
      return animation;
    };

    if (change.type === 'advance') {
      const outgoing = oldDigit.current;
      outgoing.textContent = String(change.from);
      const flip = play(outgoing.parentElement, [
        { transform: 'perspective(180px) translateY(0) rotateX(0deg)', opacity: 1 },
        { transform: 'perspective(180px) translateY(.6em) rotateX(-70deg)', opacity: 0, offset: .68 },
        { transform: 'perspective(180px) translateY(.6em) rotateX(-70deg)', opacity: 0 },
      ], FLIP_TIMING);
      if (flip) {
        flip.onfinish = () => {
          if (animations.current.includes(flip)) outgoing.textContent = '';
        };
      }
      play(digit.current, [
        { transform: 'perspective(180px) translateY(-.6em) rotateX(70deg)', opacity: 0 },
        { transform: 'perspective(180px) translateY(0) rotateX(0deg)', opacity: 1 },
      ], FLIP_TIMING);
      play(fill.current, [
        { clipPath: `inset(0 ${100 - change.from}% 0 0)` },
        { clipPath: `inset(0 ${100 - progress}% 0 0)` },
      ], RAIL_TIMING);
      play(edge.current, [{ left: `${change.from}%` }, { left: `${progress}%` }], RAIL_TIMING);
      play(leadingLight.current, [
        { opacity: 0 }, { opacity: 1, offset: .23 }, { opacity: .68, offset: .7 }, { opacity: 0 },
      ], { duration: 670, easing: 'ease-out' });
    } else if (change.type === 'trace') {
      const timing = { duration: 1150, easing: 'linear' };
      play(trace.current, [
        { strokeDashoffset: '1000px', opacity: 0 },
        { opacity: .95, offset: .1 },
        { opacity: .95, offset: .86 },
        { strokeDashoffset: '0px', opacity: 0 },
      ], timing);
      play(tip.current, [
        { strokeDashoffset: '0px', opacity: 0 },
        { opacity: 1, offset: .08 },
        { opacity: 1, offset: .88 },
        { strokeDashoffset: '-1000px', opacity: 0 },
      ], timing);
    } else {
      play(completion.current, [
        { opacity: .4, transform: 'scale(.56)' },
        { opacity: 1, transform: 'scale(1.3)', offset: .58 },
        { opacity: 1, transform: 'scale(1)' },
      ], { duration: 510, easing: 'ease-out' });
      play(pulse.current, [{ opacity: .8 }, { opacity: 0 }], { duration: 660, easing: 'ease-out' });
    }
  }, [mode, motion, pageScope, progress]);

  const waitingForProgress = job === 'printing' && progress === null;
  const measured = progress !== null;
  const visibleEstimate = job === 'printing' ? estimate : null;
  const rawArchived = archivedProgress === null ? '' : ` · ${archivedProgress}%`;

  return (
    <div className={`device-activity device-activity--${mode}`} data-tone={tone} data-job={job || undefined} data-measured={measured} data-waiting={waitingForProgress}>
      <span className="device-activity__pulse" ref={pulse} aria-hidden="true" />
      <div className="device-activity__status">
        {job === 'finished' ? <span className="device-activity__completion" ref={completion}><Check size={14} aria-hidden="true" /></span> : null}
        <span className="device-activity__job" title={jobLabel + rawArchived}>{jobLabel}{rawArchived}</span>
      </div>
      {measured || visibleEstimate ? (
        <div className="device-activity__readouts">
          {measured ? (
            <strong className="device-activity__value" aria-hidden="true">
              <span className="device-activity__value-old"><span ref={oldDigit} /><small aria-hidden="true" /></span>
              <span className="device-activity__value-current" ref={digit}><span>{progress}</span><small>%</small></span>
            </strong>
          ) : null}
          {visibleEstimate ? <ActivityEstimate estimate={visibleEstimate} mini={mode === 'mini'} /> : null}
        </div>
      ) : null}
      {waitingForProgress ? (
        <>
          <span className="device-activity__awaiting">进度待上报</span>
          <PrintingIllustration mode={mode} trace={trace} tip={tip} />
        </>
      ) : null}
      {measured ? (
        <div className={`activity-rail${mode === 'mini' ? ' mini-progress' : ''}`} style={{ '--activity-position': `${progress}%` }}
          role="progressbar" aria-label={`${displayName} 任务进度`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}
        >
          <span className="activity-rail__ticks" aria-hidden="true">
            <span className="activity-rail__fill" ref={fill} />
          </span>
          <i className="activity-rail__edge" ref={edge} aria-hidden="true"><span ref={leadingLight} /></i>
        </div>
      ) : mode === 'mini' && !waitingForProgress ? <span className="mini-progress" aria-hidden="true" /> : null}
      {measured && mode === 'full' ? (
        <div className="activity-rail__scale" aria-hidden="true">{SCALE.map((label) => <span key={label}>{label}</span>)}</div>
      ) : null}
    </div>
  );
}
