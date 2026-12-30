// Map two takes to the same stage of movement. No additional model or video decode.
#include "Motion.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

enum { N = MotifPhaseCount, End = N - 1, D = MotifTileSize, Width = MotifFeatureSize };
typedef float Table[N][N];
typedef float Tokens[N][D];

static float clamp01(float x) { return fminf(1, fmaxf(0, x)); }
static float dot96(const float *a, const float *b) {
    float s = 0;
    for (int k = 0; k < D; ++k)
        s += a[k] * b[k];
    return s;
}

// A tile votes in proportion to how much it changed from its own temporal mean.
// Pool over locations so the same gesture can move around in the frame.
static int encode(const float *film, int count, double a, double b, Tokens result) {
    if (!film || count < 4 || count > 20000 || !(a >= 0 && b <= count + .001 && b - a >= 4))
        return 0;
    int lo[N], hi[N];
    float mix[N];
    for (int i = 0; i < N; ++i) {
        double frame = fmin(a + (b - a) * i / End, count - 1);
        lo[i] = (int)frame;
        hi[i] = lo[i] + 1 < count ? lo[i] + 1 : lo[i];
        mix[i] = frame - lo[i];
    }
    memset(result, 0, sizeof(Tokens));
    float energy = 0;
    for (int cell = 0; cell < Width; cell += D) {
        Tokens patch;
        float mean[D] = {0};
        for (int i = 0; i < N; ++i) {
            const float *x = film + lo[i] * Width + cell, *y = film + hi[i] * Width + cell;
            for (int j = 0; j < D; ++j) {
                patch[i][j] = x[j] + mix[i] * (y[j] - x[j]);
                mean[j] += patch[i][j] / N;
            }
        }
        for (int i = 0; i < N; ++i) {
            for (int j = 0; j < D; ++j)
                patch[i][j] -= mean[j];
            float change = dot96(patch[i], patch[i]);
            energy += change;
            float weight = sqrtf(change);
            for (int j = 0; j < D; ++j)
                result[i][j] += weight * patch[i][j];
        }
    }
    if (!(energy > .0008f * N * (Width / D)))
        return 0;
    float mean[D] = {0};
    for (int i = 0; i < N; ++i)
        for (int j = 0; j < D; ++j)
            mean[j] += result[i][j] / N;
    for (int i = 0; i < N; ++i) {
        for (int j = 0; j < D; ++j)
            result[i][j] -= mean[j];
        float norm = sqrtf(fmaxf(.00000001f, dot96(result[i], result[i])));
        for (int j = 0; j < D; ++j)
            result[i][j] /= norm;
    }
    return 1;
}

// Accumulate all monotone paths in log space. A small tempo penalty favors
// smooth playback. A skipped phase still pays for evidence along that edge.
static const float temperature = .062f;
static void sweep(Table cost, Table accum, int dir) {
    int origin = dir > 0 ? 0 : End;
    for (int j = 0; j < N; ++j)
        accum[origin][j] = j == origin ? cost[origin][j] : 1e6f;
    for (int a = 1; a < N; ++a) {
        int i = origin + dir * a, prev = i - dir;
        for (int b = 0; b < N; ++b) {
            int j = origin + dir * b, last = b < 3 ? b : 3;
            float minCost = 1e8f, edge[4];
            for (int k = 0; k <= last; ++k) {
                int u = j - k * dir;
                float value = accum[prev][u] + .085f * abs(k - 1);
                if (k > 1)
                    value += .25f * (cost[i][j - dir] + cost[prev][u + dir] - cost[i][j] - cost[prev][u]);
                edge[k] = value;
                minCost = fminf(minCost, value);
            }
            float sum = 0;
            for (int k = 0; k <= last; ++k)
                sum += expf((minCost - edge[k]) / temperature);
            accum[i][j] = cost[i][j] + minCost - temperature * logf(sum);
        }
    }
}
static void correspondence(Table similarity, int reverse, float *path) {
    Table cost, forward, backward;
    for (int i = 0; i < N; ++i)
        for (int j = 0; j < N; ++j) {
            float drift = (float)(i - j) / End;
            cost[i][j] = 1 - (reverse ? similarity[j][i] : similarity[i][j]) + .65f * drift * drift;
        }
    sweep(cost, forward, 1);
    sweep(cost, backward, -1);
    path[0] = 0;
    path[End] = 1;
    for (int i = 1; i < End; ++i) {
        float best = 1e8f;
        for (int j = 0; j < N; ++j) {
            forward[i][j] += backward[i][j] - cost[i][j];
            best = fminf(best, forward[i][j]);
        }
        float mass = 0, total = 0;
        for (int j = 0; j < N; ++j) {
            float p = expf((best - forward[i][j]) / temperature);
            mass += p;
            total += j * p;
        }
        path[i] = fmaxf(path[i - 1], clamp01(total / (End * mass)));
    }
}
static float readAt(const float *series, float u) {
    float x = clamp01(u) * End;
    int i = (int)x;
    return i >= End ? series[End] : series[i] + (x - i) * (series[i + 1] - series[i]);
}

int motif_align(const float *first, int firstCount, double firstStart, double firstEnd, const float *second,
                int secondCount, double secondStart, double secondEnd, float *map) {
    if (!map)
        return 0;
    for (int i = 0; i < N; ++i)
        map[i] = (float)i / End;
    Tokens x, y;
    if (!encode(first, firstCount, firstStart, firstEnd, x) ||
        !encode(second, secondCount, secondStart, secondEnd, y))
        return 0;
    Table similarity;
    for (int i = 0; i < N; ++i)
        for (int j = 0; j < N; ++j)
            similarity[i][j] = dot96(x[i], y[j]);
    float f[N], r[N], warp[N];
    correspondence(similarity, 0, f);
    correspondence(similarity, 1, r);
    float fit = 0, baseline = 0, reverse = 0, cycle = 0;
    int j = 1;
    for (int i = 0; i < N; ++i) {
        float u = (float)i / End;
        cycle += fabsf(u - readAt(r, f[i])) / N;
        while (j < End && r[j] < u)
            ++j;
        float fraction = clamp01((u - r[j - 1]) / fmaxf(.000001f, r[j] - r[j - 1]));
        float inverse = (j - 1 + fraction) / End;
        warp[i] = i == 0 || i == End ? u : .5f * (f[i] + inverse);
        fit += readAt(similarity[i], warp[i]) / N;
        baseline += similarity[i][i] / N;
        reverse += similarity[i][End - i] / N;
    }
    // Stay close to linear when the directions disagree, reverse playback
    // fits as well, or retiming has little explanatory power.
    float trust = clamp01((fit - .13f) / .095f) * clamp01((.11f - cycle) / .042f) *
                  clamp01((fit - reverse - .005f) / .055f);
    float weight = trust * clamp01((fit - baseline - .018f) / .055f);
    if (!(weight > .08f))
        return 0;
    float peak = 0;
    for (int i = 1; i < End; ++i) {
        float point = (warp[i - 1] + 2 * warp[i] + warp[i + 1]) * .25f;
        float shift = .95f * weight * (point - map[i]);
        peak = fmaxf(peak, fabsf(shift));
        map[i] += shift;
    }
    if (peak < .012f) {
        for (int i = 0; i < N; ++i)
            map[i] = (float)i / End;
        return 0;
    }
    return 1;
}
