// A short recording can contain one attempt. Estimate its start and end
// from departures from both resting poses, then check it against another take.
#include "Motion.h"
#include <math.h>
#include <stdlib.h>

enum { Width = MotifFeatureSize, D = MotifTileSize, Cells = MotifGrid * MotifGrid, Limit = 180, Steps = 17 };
static int min(int a, int b) { return a < b ? a : b; }
static int max(int a, int b) { return a > b ? a : b; }
static float clamp(float x) { return fminf(1, fmaxf(0, x)); }
static int ascending(const void *a, const void *b) {
    float x = *(const float *)a, y = *(const float *)b;
    return (x > y) - (x < y);
}
static float l2(const float *a, const float *b, int n) {
    float sum = 0;
    for (int k = 0; k < n; ++k) {
        float u = a[k] - b[k];
        sum += u * u;
    }
    return sum;
}
static float blur(const float *v, int i, int n) {
    float sum = 0;
    for (int j = i - 2; j <= i + 2; ++j)
        sum += v[min(n - 1, max(j, 0))];
    return sum * .2f;
}
static float average(const float *p, int a, int b) {
    float s = 0;
    for (int t = a; t < b; ++t)
        s += p[t];
    return s / max(1, b - a);
}

int motif_take(const float *x, int n, double duration, float *range) {
    if (!x || !range || n < 15 || n > Limit || !(duration > n - 1.001 && duration <= n + .001))
        return 0;
    float begin[Width], end[Width];
    for (int k = 0; k < Width; ++k) {
        begin[k] = (x[k] + x[k + Width] + x[k + 2 * Width]) / 3;
        end[k] = (x[k + (n - 1) * Width] + x[k + (n - 2) * Width] + x[k + (n - 3) * Width]) / 3;
    }
    float change[Limit], rate[Limit], pose[Limit], speed[Limit], sorted[Limit];
    float high = 0, low = 100, peak = 0;
    for (int i = 0; i < n; ++i) {
        const float *f = x + i * Width;
        rate[i] = i ? sqrtf(l2(f, f - Width, Width) / Cells) : 0;
        change[i] = fminf(l2(f, begin, Width), l2(f, end, Width)) / Cells;
        peak = fmaxf(peak, change[i]);
    }
    for (int i = 0; i < n; ++i) {
        pose[i] = blur(change, i, n);
        high = fmaxf(high, pose[i]);
        low = fminf(low, pose[i]);
        sorted[i] = speed[i] = blur(rate, i, n);
    }
    if (high - low < .02f || average(rate, 0, n) < .015f)
        return 0;
    qsort(sorted, n, sizeof(float), ascending);
    float slow = sorted[n / 10], spread = fmaxf(.001f, sorted[9 * n / 10] - slow);
    for (int i = 0; i < n; ++i) {
        speed[i] = clamp((speed[i] - slow) / spread);
        pose[i] = (pose[i] - low) / (high - low);
    }
    // Prefer the largest sustained excursion. Bridge very short dropouts.
    float best = 0;
    int start = 0, stop = 0;
    for (int i = 0; i < n; ++i) {
        if (pose[i] < .4f)
            continue;
        int a = i, b = i + 1;
        float value = 0;
        for (; i < n && i < b + 3; ++i) {
            if (pose[i] >= .4f)
                b = i + 1;
            value += pose[i] - .24f;
        }
        --i;
        if (value > best) {
            best = value;
            start = a;
            stop = b;
        }
    }
    int span = stop - start;
    if (span < 6 || span < .2f * n || span > .96f * n)
        return 0;
    range[0] = start;
    range[1] = fmin(stop, duration);
    // When the hand comes back to rest, separate the central transfer
    // from the reach and withdrawal on either side of it.
    if (l2(x, x + (n - 1) * Width, Width) < .52f * Cells * peak) {
        int left = start + (int)(.26f * span), right = start + (int)(.74f * span), at = start;
        float center = .5f * (start + stop), activity = 0;
        for (int i = start; i < stop; ++i) {
            float u = (i - center) / (.225f * span);
            float weight = speed[i] * (.5f + .5f * pose[i]) * expf(-.5f * u * u);
            if (weight > activity) {
                activity = weight;
                at = i;
            }
        }
        float outer = .5f * (average(speed, start, left) + average(speed, right, stop));
        if (speed[at] > .78f && average(speed, left, right) > outer - .34f) {
            center = .5f * (at + center) + .05f * span;
            range[0] = center - .2f * span;
            range[1] = fmin(center + .2f * span, duration);
            return range[1] - range[0] >= 3 ? MotifTransfer : 0;
        }
    }
    return MotifExcursion;
}

// Compare what changes relative to the resting scene. Each tile contributes
// in proportion to its displacement, independent of its position in the image.
typedef struct {
    float subject[D], change[D], sequence[Steps][D], object[Steps][D];
} Trace;
static float dot(const float *a, const float *b) {
    float y = 0;
    for (int d = 0; d < D; ++d)
        y += a[d] * b[d];
    return y;
}
static void normalize(float *a) {
    float z = 1 / sqrtf(fmaxf(.000001f, dot(a, a)));
    for (int d = 0; d < D; ++d)
        a[d] *= z;
}
static void trace(const float *x, int n, double a, double b, Trace *out) {
    float mean[D] = {0}, objectMean[D] = {0};
    for (int i = 0; i < Steps; ++i) {
        double t = fmin(n - 1, a + (b - a) * i / (Steps - 1));
        int lo = (int)t, hi = min(n - 1, lo + 1);
        float f = t - lo;
        for (int cell = 0; cell < Width; cell += D) {
            const float *u = x + lo * Width + cell, *v = x + hi * Width + cell;
            float delta[D], current[D];
            for (int k = 0; k < D; ++k) {
                current[k] = u[k] + f * (v[k] - u[k]);
            }
            normalize(current);
            for (int k = 0; k < D; ++k) {
                float value = current[k];
                const float *z = x + cell + k;
                float background = (z[0] + z[Width] + z[2 * Width] + z[(n - 1) * Width] + z[(n - 2) * Width] +
                                    z[(n - 3) * Width]) /
                                   6;
                out->subject[k] += value;
                delta[k] = value - background;
            }
            // Local contrast concentrates the vote on a few salient patches,
            // so weak displacements from a camera pan do not dominate.
            float mass = dot(delta, delta);
            mass *= mass;
            for (int k = 0; k < D; ++k) {
                out->object[i][k] += mass * current[k];
                objectMean[k] += mass * current[k] / Steps;
                out->sequence[i][k] += mass * delta[k];
                out->change[k] += mass * delta[k];
            }
        }
    }
    for (int k = 0; k < D; ++k)
        mean[k] = out->change[k] / Steps;
    normalize(out->subject);
    normalize(out->change);
    for (int i = 0; i < Steps; ++i) {
        for (int k = 0; k < D; ++k)
            out->sequence[i][k] -= mean[k];
        for (int k = 0; k < D; ++k)
            out->object[i][k] -= objectMean[k];
        normalize(out->sequence[i]);
        normalize(out->object[i]);
    }
}
// This visual fallback compares takes with a shared layout. Similar
// small objects alone are weak evidence across unrelated scenes.
static float layout(const float *x, int n, const float *y, int m) {
    float total = 0;
    for (int i = 0; i < Width; i += D) {
        float a[D] = {0}, b[D] = {0};
        for (int j = 0; j < n; ++j)
            for (int k = 0; k < D; ++k)
                a[k] += x[j * Width + i + k];
        for (int j = 0; j < m; ++j)
            for (int k = 0; k < D; ++k)
                b[k] += y[j * Width + i + k];
        normalize(a);
        normalize(b);
        total += dot(a, b);
    }
    return total / Cells;
}

float motif_link(const float *x, int n, double a, double b, const float *y, int m, double duration,
                 float *candidate) {
    if (!candidate || n > Limit || m > Limit || !(a >= 0 && b <= n + .001 && b - a >= .32 * n))
        return 0;
    float ref[2];
    if (motif_take(x, n, n, ref) != MotifExcursion || motif_take(y, m, duration, candidate) != MotifExcursion)
        return 0;
    float overlap = (fmin(b, ref[1]) - fmax(a, ref[0])) / (fmax(b, ref[1]) - fmin(a, ref[0]));
    float span = candidate[1] - candidate[0];
    if (overlap < .64f || span < .32f * m || span < .3f * (b - a) || span > 3.3f * (b - a))
        return 0;
    Trace q = {0}, t = {0};
    trace(x, n, a, b, &q);
    trace(y, m, candidate[0], candidate[1], &t);
    float subject = dot(q.subject, t.subject), change = dot(q.change, t.change), fit = 0, reverse = 0,
          object = 0;
    for (int i = 0; i < Steps; ++i) {
        fit += dot(q.sequence[i], t.sequence[i]) / Steps;
        object += dot(q.object[i], t.object[i]) / Steps;
        reverse += dot(q.sequence[i], t.sequence[Steps - 1 - i]) / Steps;
    }
    float evidence = .55f * object + .45f * fit;
    if (subject < .62f || change < .18f || evidence < -.045f || reverse > fit + .16f)
        return 0;
    if (layout(x, n, y, m) < .65f)
        return 0;
    float score = 31 + 20 * change + 22 * evidence + 17 * subject;
    return fminf(91, score);
}
