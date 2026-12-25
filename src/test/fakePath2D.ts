/** jsdom has no Path2D; this one records its curve, so tests can compare what was drawn. */
export class FakePath2D {
    private segments: Array<{ op: string; coords: number[] }> = [];

    moveTo(...coords: number[]): void {
        this.segments.push({ op: 'M', coords });
    }

    quadraticCurveTo(...coords: number[]): void {
        this.segments.push({ op: ' Q', coords });
    }

    closePath(): void {
        this.segments.push({ op: ' Z', coords: [] });
    }

    /** Every coordinate as [x, y, x, y, …], scaled. */
    coords(scaleX = 1, scaleY = 1): number[] {
        return this.segments.flatMap((s) => s.coords.map((v, i) => v * (i % 2 === 0 ? scaleX : scaleY)));
    }

    /** As SVG path data, the way getSvgPathFromStroke writes it. */
    get d(): string {
        return this.segments
            .map(({ op, coords }) => {
                const pairs: string[] = [];
                for (let i = 0; i < coords.length; i += 2) {
                    pairs.push(`${coords[i]!.toFixed(2)},${coords[i + 1]!.toFixed(2)}`);
                }
                return op + pairs.join(' ');
            })
            .join('');
    }
}
