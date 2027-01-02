import type { CallDevice } from '@/features/call/localMedia';
import { fieldClassName } from '@/ui/classNames';

interface DevicePickerProps {
    label: string;
    devices: CallDevice[];
    value: string | null;
    disabled: boolean;
    defaultLabel?: string;
    onChange: (deviceId: string | null) => void;
}

export const DevicePicker = ({
    label,
    devices,
    value,
    disabled,
    defaultLabel = 'Default',
    onChange,
}: DevicePickerProps) => (
    <label className="flex min-w-0 flex-col gap-1.5 text-[13px] font-semibold text-ink">
        {label}
        <select
            className={fieldClassName('sm', 'min-h-10 truncate font-normal disabled:opacity-60')}
            value={value ?? ''}
            disabled={disabled || !devices.length}
            onChange={(event) => onChange(event.target.value || null)}
        >
            <option value="">{defaultLabel}</option>
            {devices.map(({ deviceId, label }) => (
                <option key={deviceId} value={deviceId}>
                    {label}
                </option>
            ))}
        </select>
    </label>
);

const BARS = 16;

export const MicrophoneLevel = ({ level }: { level: number }) => (
    <div
        role="meter"
        aria-label="Microphone level"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(level * 100)}
        className="flex gap-[3px]"
    >
        {Array.from({ length: BARS }, (_, index) => (
            <span
                key={index}
                className={`h-2 flex-1 rounded-sm ${index < level * BARS ? 'bg-green-700' : 'bg-stone-300'}`}
            />
        ))}
    </div>
);
