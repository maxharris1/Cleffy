import { useEffect, useState, type ReactNode } from 'react';

import { DevicePicker, MicrophoneLevel } from '@/features/call/CallMediaControls';
import {
    createAudioLevelMeter,
    enumerateCallDevices,
    type CallDevices,
    type MediaPreferences,
} from '@/features/call/localMedia';
import { formatAppliedAudioSettings } from '@/features/call/musicAudio';
import { Dialog } from '@/ui/Dialog';
import { Segmented } from '@/ui/Segmented';

const LiveLevel = ({ stream }: { stream: MediaStream | null }) => {
    const [level, setLevel] = useState(0);
    useEffect(() => {
        if (!stream?.getAudioTracks().length || !globalThis.AudioContext) return;
        try {
            const meter = createAudioLevelMeter(stream, { onLevel: setLevel });
            return () => meter.stop();
        } catch {
            return;
        }
    }, [stream]);
    return <MicrophoneLevel level={level} />;
};

interface SwitchProps {
    label: string;
    description?: string;
    checked: boolean;
    disabled?: boolean;
    onChange: (enabled: boolean) => void;
}

const SettingSwitch = ({ label, description, checked, disabled, onChange }: SwitchProps) => (
    <label className="flex cursor-pointer items-start gap-3 text-sm font-semibold text-ink">
        <span className="flex-1">
            {label}
            {description && <span className="mt-0.5 block text-xs font-normal text-ink-muted">{description}</span>}
        </span>
        <button
            type="button"
            role="switch"
            aria-label={label}
            aria-checked={checked}
            disabled={disabled}
            className="flex h-[26px] w-11 rounded-full bg-stone-400 p-[3px] aria-checked:bg-accent disabled:opacity-60"
            onClick={() => onChange(!checked)}
        >
            <span className={`size-5 rounded-full bg-white ${checked ? 'ml-auto' : ''}`} />
        </button>
    </label>
);

interface CallSettingsProps {
    children: ReactNode;
    stream: MediaStream | null;
    name: string;
    preferences: MediaPreferences;
    onChange: (patch: Partial<MediaPreferences>) => void;
    mirrored: boolean;
    onMirror: (enabled: boolean) => void;
    lowData: boolean;
    onLowData: (enabled: boolean) => void;
    busy: boolean;
    onClose: () => void;
}

export const CallSettingsSheet = ({
    children,
    stream,
    name,
    preferences,
    onChange,
    mirrored,
    onMirror,
    lowData,
    onLowData,
    busy,
    onClose,
}: CallSettingsProps) => {
    const [devices, setDevices] = useState<CallDevices>({ cameras: [], microphones: [], speakers: [] });
    useEffect(() => {
        const media = navigator.mediaDevices;
        if (!media?.enumerateDevices) return;
        const refresh = () =>
            void enumerateCallDevices(media)
                .then(setDevices)
                .catch(() => undefined);
        refresh();
        media.addEventListener?.('devicechange', refresh);
        return () => media.removeEventListener?.('devicechange', refresh);
    }, []);
    const mic = stream?.getAudioTracks()[0];
    const camera = stream?.getVideoTracks()[0];
    return (
        <Dialog label="Call settings" sheet maxWidth={440} onClose={onClose}>
            <div className="flex flex-col gap-4">
                {children}
                <DevicePicker
                    label="Camera"
                    devices={devices.cameras}
                    value={camera?.getSettings?.().deviceId ?? preferences.cameraId}
                    disabled={busy}
                    onChange={(cameraId) => onChange({ cameraId })}
                />
                <DevicePicker
                    label="Microphone"
                    devices={devices.microphones}
                    value={mic?.getSettings?.().deviceId ?? preferences.microphoneId}
                    disabled={busy}
                    onChange={(microphoneId) => onChange({ microphoneId })}
                />
                <LiveLevel stream={stream} />
                {typeof HTMLMediaElement.prototype.setSinkId === 'function' && (
                    <DevicePicker
                        label="Speakers"
                        devices={devices.speakers}
                        value={preferences.speakerId}
                        defaultLabel="System default"
                        disabled={busy}
                        onChange={(speakerId) => onChange({ speakerId })}
                    />
                )}
                <hr className="border-panel-line" />
                <SettingSwitch
                    label="Music sound"
                    description="Sends your piano at full quality. Turns off the call's echo and noise trimming."
                    checked={preferences.musicSound}
                    disabled={busy}
                    onChange={(musicSound) => onChange({ musicSound })}
                />
                <SettingSwitch
                    label="I'm wearing headphones"
                    description="Headphones stop the other person hearing themselves back."
                    checked={preferences.headphones}
                    disabled={busy}
                    onChange={(headphones) => onChange({ headphones })}
                />
                <div className="flex flex-col gap-1.5">
                    <span className="text-sm font-semibold text-ink">Video quality</span>
                    <Segmented
                        label="Video quality"
                        size="md"
                        disabled={busy || !camera}
                        options={[
                            { value: 'auto', label: 'Auto' },
                            { value: 'low', label: 'Low data' },
                        ]}
                        value={lowData ? 'low' : 'auto'}
                        onChange={(value) => onLowData(value === 'low')}
                    />
                </div>
                <SettingSwitch label="Mirror my video" checked={mirrored} onChange={onMirror} />
                {mic?.getSettings && <p className="text-xs text-ink-muted">{formatAppliedAudioSettings(mic)}</p>}
                <p className="border-t border-panel-line pt-3 text-xs text-ink-muted [overflow-wrap:anywhere]">
                    Video and sound go straight between you and {name}. Cleffy doesn't record calls.
                </p>
            </div>
        </Dialog>
    );
};
