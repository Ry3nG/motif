// Propose a complete cycle by its fundamental frequency. Also look for
// irregular recurrences and object transfers. Verify the chosen interval
// against independent matches in the source footage.
#include "Motion.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

enum {
    Side = MotifGrid,
    D = MotifTileSize,
    Width = MotifFeatureSize,
    Cells = Side * Side,
    Pooled = 4 * D,
    Block = 384,
    Kinds = 2
};
static const int spans[] = {5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 18, 21, 24, 28, 32, 38, 45, 52, 63};

// A linear listwise ranker over transfer motion statistics.
static const float transferWeights[] = {
    2.3346530f,  -2.9391816f, 4.6493288f,   -0.0058778f, -0.4963963f, -1.0777694f, 0.1109602f,  1.8235266f,
    0.8471503f,  -1.0618473f, -28.3067777f, 1.6514082f,  -1.2684352f, -0.4212509f, 0.3993524f,  0.2169696f,
    -0.2911503f, -1.7127509f, -0.5649676f,  -0.4128765f, -0.5383202f, -1.0796771f, -4.3544758f, 0.0014115f,
    2.4923812f,  -0.0302125f, -1.5173635f,  0.8466680f,  -0.0246733f, 1.5593029f};

typedef struct {
    int start, length;
    float rank, agreement, periodicity;
    int matches;
    float support;
    int adjacent;
} Seed;

typedef struct {
    int n;
    float g[Block * Block], motion[Block], speed[Block], typical[Block], ends[Block];
    double integral[Block + 1][Block + 1], diag[Block + 1][Block + 1];
} Profile;

static float saturate(float x) { return fminf(1, fmaxf(0, x)); }
static int clampIndex(int x, int n) { return x < 0 ? 0 : x >= n ? n - 1 : x; }

static float distance(const Profile *p, int i, int j) {
    return fmaxf(0, .5f * (p->g[i * (p->n + 1)] + p->g[j * (p->n + 1)]) - p->g[i * p->n + j]);
}

// Pool the grid into quadrants, preserving directional changes. The squared
// distance between temporal means needs just four integral-image reads.
static int profile(Profile *p, const float *x, int n) {
    p->n = n;
    float *vectors = calloc((size_t)n * Pooled, sizeof(float));
    if (!vectors)
        return -1;
    float center[Pooled] = {0}, speed[Block + 1] = {0};
    for (int t = 0; t < n; ++t) {
        const float *f = x + t * Width;
        float *out = vectors + t * Pooled;
        float e = 0;
        for (int cell = 0; cell < Cells; ++cell) {
            int zone = (cell / Side >= Side / 2) * 2 + (cell % Side >= Side / 2);
            for (int k = 0; k < D; ++k) {
                int i = cell * D + k;
                out[zone * D + k] += f[i] / (Cells / 4);
                if (t > 0) {
                    float diff = f[i] - f[i - Width];
                    e += diff * diff;
                }
            }
        }
        speed[t] = sqrtf(e / Cells);
        for (int i = 0; i < Pooled; ++i)
            center[i] += out[i] / n;
    }
    float mean = 0;
    for (int i = 0; i < n; ++i) {
        for (int j = 0; j < Pooled; ++j)
            vectors[i * Pooled + j] -= center[j];
        mean += speed[i] / n;
    }
    if (mean < .008f) {
        free(vectors);
        return 0;
    }
    motif_compare(vectors, n, vectors, n, Pooled, p->g);
    free(vectors);
    float variance = 0;
    for (int i = 0; i < n; ++i)
        variance += p->g[i * n + i] / n;
    if (!(variance > 1e-5f))
        return 0;
    for (int i = 0; i < n * n; ++i)
        p->g[i] /= variance;
    for (int i = 0; i < n; ++i)
        p->motion[i] = (speed[i] + speed[i + 1]) / (2 * mean);
    for (int i = 0; i < n; ++i) {
        p->speed[i] =
            .25f * (p->motion[clampIndex(i - 1, n)] + 2 * p->motion[i] + p->motion[clampIndex(i + 1, n)]);
        double sum = 0;
        for (int j = 0; j < n; ++j) {
            double value = p->g[i * n + j];
            sum += value;
            p->integral[i + 1][j + 1] = p->integral[i][j + 1] + sum;
            p->diag[i + 1][j + 1] = p->diag[i][j] + value;
        }
        p->typical[i] = .5f * (1 + p->g[i * n + i]);
        p->ends[i] =
            .25f * (distance(p, i, 0) + distance(p, i, 1) + distance(p, i, n - 2) + distance(p, i, n - 1));
    }
    return 1;
}
static float covariance(const Profile *p, int i, int j, int len) {
    int a = i + len, b = j + len;
    double total = p->integral[a][b] - p->integral[i][b] - p->integral[a][j] + p->integral[i][j];
    return (float)((p->diag[a][b] - p->diag[i][j] - total / len) / len);
}
static float motion(const Profile *p, int i) { return fminf(3, p->motion[clampIndex(i, p->n)]); }
static float edge(const Profile *p, int i) {
    i = clampIndex(i, p->n);
    return .25f * (motion(p, i - 1) + 2 * motion(p, i) + motion(p, i + 1));
}
typedef struct {
    float energy, avg, border, flat, active;
} WindowShape;
static void propose(const Profile *p, int len, Seed best[Kinds]) {
    int size = p->n - len + 1;
    WindowShape w[Block];
    for (int i = 0; i < size; ++i) {
        float sum = 0, square = 0, active = 0;
        for (int j = i; j < i + len; ++j) {
            float v = p->speed[j];
            sum += v;
            square += v * v;
            active += v > .45f;
        }
        float avg = sum / len;
        float border = (p->speed[i] + p->speed[clampIndex(i + len, p->n)]) / (2 * avg + .1f);
        w[i] = (WindowShape){fmaxf(1e-8f, covariance(p, i, i, len)), avg, border,
                             avg / sqrtf(fmaxf(1e-5f, square / len)), active / len};
    }
    for (int i = 0; i < size; ++i) {
        if (w[i].energy < .008f)
            continue;
        float row[Block] = {0};
        for (int j = 0; j < size; ++j) {
            if (abs(i - j) < len)
                continue;
            float x = w[i].energy, y = w[j].energy;
            float correlation = covariance(p, i, j, len) / sqrtf(x * y);
            float balance = sqrtf(fminf(x, y) / fmaxf(x, y));
            row[j] = saturate(correlation) * (.6f + .4f * balance);
        }
        float count = 0, high = 0, agree = 0, period = 0, adjacent = 0, top[4] = {0};
        for (int j = 0; j < size; ++j) {
            float q = row[j];
            if (q < .01f || (j > 0 && q <= row[j - 1]) || (j + 1 < size && q < row[j + 1]))
                continue;
            float weight = saturate((q - .24f) / .76f);
            count += weight * weight;
            agree += weight * weight * w[j].border;
            high += saturate((q - .6f) / .4f);
            int d = abs(i - j);
            if (d == len)
                adjacent += q;
            if (q > period)
                period = fmaxf(period, q * expf(-2 * fmaxf(0, (float)d / len - 1.06f)));
            for (int k = 0; k < 4; ++k)
                if (q > top[k]) {
                    float save = top[k];
                    top[k] = q;
                    q = save;
                }
        }
        if (top[0] < .20f)
            continue;
        int j = clampIndex(i + len, p->n), mid = i + len / 2;
        float energy = w[i].energy, avg = w[i].avg;
        float left = .5f * (edge(p, i) + edge(p, i - 1)), right = .5f * (edge(p, j) + edge(p, j + 1));
        float mid1 = motion(p, i + len / 4), mid2 = motion(p, mid), mid3 = motion(p, j - len / 4);
        float peak =
            (fminf(mid1, fminf(mid2, mid3)) + fmaxf(mid1, fmaxf(mid2, mid3)) + (mid1 + mid2 + mid3) / 3) / 3;
        float a = distance(p, i, mid), b = distance(p, j, mid), logLen = logf(len / 12.f);
        float features[] = {top[0],
                            logf(.5f + count),
                            .25f * (top[0] + top[1] + top[2] + top[3]),
                            log1pf(high),
                            logLen,
                            logLen * logLen,
                            fminf(2, energy),
                            saturate(energy * 2),
                            fminf(2, avg),
                            fminf(2, w[i].border),
                            w[i].flat,
                            w[i].active,
                            period,
                            fmaxf(-1, fminf(1, p->typical[mid] - .5f * (p->typical[i] + p->typical[j]))),
                            fminf(3, fminf(a, b) / (energy + .05f)),
                            distance(p, i, j) / (energy + .07f),
                            (a + b) / (2 * energy + .14f),
                            left,
                            right,
                            peak,
                            .5f * (motion(p, i - len / 4) + motion(p, j + len / 4)),
                            p->typical[i],
                            p->typical[j],
                            p->ends[i],
                            p->ends[j],
                            p->ends[mid],
                            fminf(2, agree / (count + .25f)),
                            adjacent,
                            fminf(2, fabsf(p->speed[i] - p->speed[j]) / (avg + .01f)),
                            fminf(1.25f, avg) * expf(-.5f * w[i].border)};
        float scores[Kinds] = {(top[0] + .4f * log1pf(count)) * (1 - expf(-energy * 8)) * powf(len, .22f)};
        _Static_assert(sizeof(transferWeights) == sizeof(features), "Transfer feature count");
        for (size_t k = 0; k < sizeof(features) / sizeof(features[0]); ++k)
            scores[1] += transferWeights[k] * features[k];
        for (int k = 0; k < Kinds; ++k)
            if (!best[k].length || scores[k] > best[k].rank)
                best[k] = (Seed){i, len, scores[k], top[0], period, 0, 0, 0};
    }
}

// A repeated oscillation has a fundamental frequency and a phase. Project
// each window onto a cosine and sine of the proposed period. Peaks count
// independent recurrences. Quiet lead-in and exit poses break phase ties.
typedef struct {
    double c, s;
} Wave;
static Wave advance(Wave a, Wave step, double delta) {
    a.c += delta;
    return (Wave){a.c * step.c + a.s * step.s, a.s * step.c - a.c * step.s};
}

static float posture(const double *axis, int n, int start, int count, int dir, double mean, double norm) {
    double sum = 0;
    for (int i = 0; i < count; ++i) {
        double a = axis[clampIndex(start + i * dir, n)];
        sum += fmax(-1, fmin(1, (a - mean) / norm));
    }
    return (float)(sum / count);
}

// Use the full grid here. Pooling opposite sides of a moving limb can
// cancel the fundamental and leave a strong half-period.
static int spatialKernel(Profile *p, const float *x) {
    int n = p->n;
    motif_compare(x, n, x, n, Width, p->g);
    double means[Block] = {0}, global = 0, variance = 0;
    for (int i = 0; i < n; ++i) {
        for (int j = 0; j < n; ++j)
            means[i] += p->g[i * n + j];
        means[i] /= n;
        global += means[i] / n;
        variance += p->g[i * (n + 1)] / (double)n;
    }
    variance = fmax(.00001, variance - global);
    // A nearby frame should explain some of the variation. Testing several
    // short lags also admits fast repetitions that alias at the sample rate.
    double closest = variance;
    for (int lag = 1; lag <= 8; ++lag) {
        double change = 0;
        for (int i = 0; i < n - lag; ++i)
            change += distance(p, i, i + lag);
        closest = fmin(closest, change / (n - lag));
    }
    if (closest > .75 * variance)
        return 0;
    for (int i = 0; i < n; ++i) {
        double sum = 0;
        for (int j = 0; j < n; ++j) {
            p->g[i * n + j] = (p->g[i * n + j] - means[i] - means[j] + global) / variance;
            sum += p->g[i * n + j];
            p->integral[i + 1][j + 1] = p->integral[i][j + 1] + sum;
        }
    }
    return 1;
}

static void oscillation(Profile *p, int len, Seed *best) {
    const int n = p->n, size = n - len;
    const double angle = 6.283185307179586 / len, factor = 2. / len;
    const Wave step = {cos(angle), sin(angle)};
    Wave basis[64], wave[Block] = {0};
    double a[Block], power[Block], fit[Block], energy[Block];
    for (int t = 0; t < len; ++t) {
        basis[t] = (Wave){factor * cos(t * angle), factor * sin(t * angle)};
        for (int j = 0; j < n; ++j) {
            wave[j].c += basis[t].c * p->g[t * n + j];
            wave[j].s += basis[t].s * p->g[t * n + j];
        }
    }
    // Sliding DFT on rows, then columns of the similarity matrix.
    for (int i = 0; i < size; ++i) {
        int j = i + len;
        double e = 0, c = 0, s = 0;
        for (int k = 0; k < len; ++k) {
            c += wave[i + k].c * basis[k].c;
            s += wave[i + k].s * basis[k].s;
            e += p->g[(i + k) * (n + 1)];
        }
        e = e / len - (p->integral[i][i] + p->integral[j][j] - 2 * p->integral[i][j]) / (len * len);
        power[i] = fmax(.000001, c);
        energy[i] = fmax(1e-7, e);
        fit[i] = saturate((power[i] + fmax(.000001, s)) / (2 * energy[i]));
        a[i] = saturate(power[i] / (2 * energy[i]));
        for (int t = 0; t < n; ++t) {
            p->diag[i + 1][t + 1] = wave[t].c;
            wave[t] = advance(wave[t], step, factor * (p->g[j * n + t] - p->g[i * n + t]));
        }
    }
    for (int i = 0; i < size; ++i) {
        double *axis = &p->diag[i + 1][1];
        Wave corr = {0};
        double mean = 0;
        for (int t = 0; t < len; ++t) {
            corr.c += basis[t].c * axis[t];
            corr.s += basis[t].s * axis[t];
            mean += axis[i + t] / len;
        }
        float row[Block] = {0}, left = 0, right = 0, top = 0;
        for (int t = 0; t < size; ++t) {
            float lag = fabsf((float)(t - i)) / len;
            if (lag >= .69f) {
                float q = saturate(2 * corr.c / (power[i] + power[t] + .015)) * powf(fit[t], .45f);
                row[t] = q;
                top = fmaxf(top, q);
                float value = q * expf(-2 * fabsf(lag - 1));
                if (t < i)
                    left = fmaxf(left, value);
                else
                    right = fmaxf(right, value);
            }
            corr = advance(corr, step, factor * (axis[t + len] - axis[t]));
        }
        float support = 0;
        int first = i, last = i;
        for (int t = 0; t < size; ++t) {
            if ((t > 0 && row[t] < row[t - 1]) || (t + 1 < size && row[t] <= row[t + 1]))
                continue;
            float q = row[t] * row[t];
            support += q;
            if (q >= .15f) {
                if (t < first)
                    first = t;
                if (t > last)
                    last = t;
            }
        }
        int reach = (int)(len * .42 + .5);
        double norm = power[i] + .01;
        float prior = .25f * posture(axis, n, 0, 3, 1, mean, norm) +
                      .1f * posture(axis, n, n - 1, 3, -1, mean, norm) +
                      .2f * posture(axis, n, first, reach, -1, mean, norm) +
                      .1f * posture(axis, n, last + len, reach, 1, mean, norm);
        float closed = 1 - saturate(distance(p, i, i + len) / (2 * energy[i] + .022));
        float rank = .5f * a[i] + .4f * fit[i] + .25f * closed + .25f * (left + right) + .2f * top +
                     .3f * logf(.5f + support) + .15f * logf(len) + prior;
        if (!best->length || rank > best->rank)
            *best = (Seed){i, len, rank, top, left + right, 0, 0, 0};
    }
}

// Score proposed examples by independent support from ordinary searches.
// The selection never changes the user's threshold or accepts a result.
static int verify(const float *x, int n, double duration, Seed *s, int (*cancel)(void *), void *ctx) {
    if (!s->length)
        return 0;
    MotifMatch hits[64];
    float end = fminf(duration, s->start + s->length);
    if (end - s->start < 3 || motif_variation(x, n, s->start, end) < .0015f)
        return 0;
    int m = motif_find(x, n, s->start, end, x, n, duration, MotifCheckProposal, hits, 64, cancel, ctx);
    if (m < 0)
        return m;
    for (int k = 0; k < m && hits[k].score >= 54.5f; ++k) {
        s->matches++;
        s->support += saturate((hits[k].score - 48) / 28.f);
    }
    if (s->matches == 1 && hits[0].score < 74)
        s->matches = 0;
    if (s->matches > 0 && s->length <= 8 && hits[0].score < 69 && s->periodicity < .4f)
        s->matches = 0;
    float centers[65] = {.5f * (s->start + end)};
    for (int i = 0; i < s->matches; ++i) {
        float t = .5f * (hits[i].start + hits[i].end);
        int j = i + 1;
        while (j > 0 && centers[j - 1] > t) {
            centers[j] = centers[j - 1];
            --j;
        }
        centers[j] = t;
    }
    for (int i = 0; i < s->matches; ++i) {
        float gap = (centers[i + 1] - centers[i]) / s->length;
        if (gap > .65f && gap < 1.43f)
            ++s->adjacent;
    }
    return 0;
}
static Seed selectSeed(Seed *p) {
    Seed shape = p[0], transfer = p[1];
    int spaced = shape.periodicity < .45f && (shape.agreement < .64f || shape.rank < 1.4f);
    if (spaced && transfer.matches >= 2 && transfer.matches >= shape.matches && transfer.support >= .8f)
        return transfer;
    return shape.matches ? shape : transfer;
}

int motif_discover(const float *features, int count, double duration, float *range, int (*cancel)(void *),
                   void *context) {
    if (!features || count < 1 || count > 20000 || !(duration > count - 1.001 && duration <= count + .001) ||
        !range)
        return -1;
    if (count < 10)
        return 0;
    Profile *p = calloc(1, sizeof(*p));
    if (!p)
        return -1;
    int result = 0;
    float best = 0;
    const int hop = Block - 96;
    int blocks = count > Block ? 1 + (count - Block + hop - 1) / hop : 1;
    for (int b = 0; b < blocks; ++b) {
        if (cancel && cancel(context)) {
            result = -2;
            break;
        }
        int start = blocks == 1 ? 0 : (count - Block) * b / (blocks - 1);
        int n = count < Block ? count : Block;
        double end = fmin(n, duration - start);
        const float *x = features + start * Width;
        int valid = profile(p, x, n);
        if (valid < 0) {
            result = -1;
            break;
        }
        if (!valid)
            continue;
        Seed seeds[Kinds] = {0};
        for (size_t k = 0; k < sizeof(spans) / sizeof(spans[0]) && 2 * spans[k] <= n; ++k) {
            if (cancel && cancel(context)) {
                result = -2;
                goto done;
            }
            propose(p, spans[k], seeds);
        }
        Seed regular = {0};
        if (!spatialKernel(p, x))
            continue;
        for (int length = 4; length <= 59 && length * 2 <= n; ++length) {
            if (cancel && cancel(context)) {
                result = -2;
                goto done;
            }
            oscillation(p, length, &regular);
        }
        int check = verify(x, n, end, &regular, cancel, context);
        if (check < 0) {
            result = check;
            goto done;
        }
        int consecutive = regular.adjacent > 0 && regular.adjacent * 3 >= regular.matches;
        int intermittent = regular.matches > 0 && regular.support >= 3 && regular.agreement > .65f;
        int periodic = regular.periodicity > .4f && (consecutive || intermittent);
        if (!periodic && seeds[0].agreement < .30f)
            continue;
        for (int i = 0; !periodic && i < Kinds; ++i) {
            int status = verify(x, n, end, seeds + i, cancel, context);
            if (status < 0) {
                result = status;
                goto done;
            }
        }
        Seed pick = periodic ? regular : selectSeed(seeds);
        float value = pick.support * sqrtf(pick.length);
        if (pick.matches > 0 && value > best) {
            range[0] = start + pick.start;
            range[1] = fmin(duration, range[0] + pick.length);
            best = value;
            result = 1;
        }
    }
done:
    free(p);
    return result;
}
